from dotenv import load_dotenv
load_dotenv()

import operator
import re
from typing import Annotated, Callable, Optional
from typing_extensions import TypedDict

from langchain_core.messages import AIMessage, BaseMessage, HumanMessage
from langgraph.graph.message import add_messages
from langgraph.graph import START ,END, StateGraph

from chain import DEFAULT_MODEL, build_chains


REFLECT = "reflect" 
GENERATE = "generate"
TARGET_SCORE = 9.0   # stop as soon as the critic scores a draft at least this high
MAX_ROUNDS = 5       # safety cap: max drafts (each one gets critiqued)
CHAR_LIMIT = 280
OVER_LIMIT_CAP = 6.0  # a tweet too long to post can't pass or win
FLAG_CAP = 7.0        # vague filler or a logic slip caps the draft here
DIMENSIONS = ("Hook", "Specificity", "Logic", "Voice")

# How each draft was produced
FIRST, REFINE, NEW_ANGLE = "first", "refine", "new_angle"

_SCORE_RE = re.compile(r"score\W{0,5}(\d+(?:\.\d+)?)\s*(?:/|out of)\s*10", re.I)
_FALLBACK_RE = re.compile(r"(\d+(?:\.\d+)?)\s*/\s*10")


def parse_score(text: str) -> Optional[float]:
    """Pull the `Score: N/10` the critic was asked to lead with. None if it didn't give one."""
    match = _SCORE_RE.search(text) or _FALLBACK_RE.search(text)
    if not match:
        return None
    return max(0.0, min(10.0, float(match.group(1))))


_DIM_RE = re.compile(
    r"^[\s*\-•#]*\**\s*(hook|specificity|logic|voice)\s*\**\s*:?\s*\**\s*(\d+(?:\.\d+)?)\s*/\s*10\s*\**\s*[—–\-:]*\s*(.*)$",
    re.I | re.M,
)
_FLAG_RE = re.compile(
    r"^[\s*\-•#]*\**\s*(vague filler|logic slip)\s*\**\s*:?\s*\**\s*(yes|no)\b\s*\**\s*[—–\-:]*\s*(.*)$",
    re.I | re.M,
)


_EXAMPLE_PAREN_RE = re.compile(r"\s*\((?:e\.g\.|eg\.|for example|such as|like)[^)]*\)", re.I)
_EXAMPLE_CLAUSE_RE = re.compile(r",?\s*\b(?:e\.g\.,?|for example,?|such as)\s+[^.;]*", re.I)
_VAGUE_FIX_RE = re.compile(r"^[\s*\-•]*\**\s*(?:too |slightly |very )?(?:abstract|vague|broad|generic)\b", re.I)
_QUOTE_RE = re.compile(r"[\"“']([^\"”']{3,60})[\"”']")


def _fix_lines(critique: str) -> list:
    """Lines after the `Fixes:` header (the critic's suggestions)."""
    parts = re.split(r"^[\s*_#]*fixes\b\W*$", critique, maxsplit=1, flags=re.I | re.M)
    return parts[1].splitlines() if len(parts) == 2 else []


def clean_critique(critique: str) -> str:
    """Enforce 'diagnose, don't prescribe': drop example wording the critic slipped into its fixes."""
    parts = re.split(r"(^[\s*_#]*fixes\b\W*$)", critique, maxsplit=1, flags=re.I | re.M)
    if len(parts) != 3:
        return critique
    head, header, fixes = parts
    fixes = _EXAMPLE_PAREN_RE.sub("", fixes)
    fixes = "\n".join(_EXAMPLE_CLAUSE_RE.sub("", line) for line in fixes.splitlines())
    return head + header + fixes


def grade(critique: str, draft: str) -> dict:
    """Turn the critic's rubric into one score, with the hard caps applied in code.

    Overall = mean of the dimension scores (rounded to 0.5). A yes on vague filler or
    logic slip caps it at FLAG_CAP; going over the character limit caps it at OVER_LIMIT_CAP.
    """
    rubric = {}
    for name, value, reason in _DIM_RE.findall(critique):
        rubric.setdefault(name.capitalize(), {"score": min(10.0, float(value)), "reason": reason.strip()})
    flags = {name.lower(): (answer.lower() == "yes", detail.strip()) for name, answer, detail in _FLAG_RE.findall(critique)}
    # Small critics often say "Vague filler: no" and then list a "Too abstract: ..." fix.
    # Their own fix wins: treat it as vague filler.
    if not flags.get("vague filler", (False, ""))[0]:
        for line in _fix_lines(critique):
            if _VAGUE_FIX_RE.match(line):
                quoted = _QUOTE_RE.search(line)
                flags["vague filler"] = (True, (f'"{quoted.group(1)}"' if quoted else line.strip(" -*•")[:60]) + " (flagged in fixes)")
                break

    if rubric:
        raw = round(sum(d["score"] for d in rubric.values()) / len(rubric) * 2) / 2
    else:
        raw = parse_score(critique)  # critic ignored the format: take any N/10 it gave
    if raw is None:
        return {"score": None, "raw": None, "rubric": rubric, "caps": []}

    caps = []
    for key, label in (("vague filler", "Vague filler"), ("logic slip", "Logic slip")):
        hit, detail = flags.get(key, (False, ""))
        if hit:
            caps.append({"cap": FLAG_CAP, "reason": label, "detail": detail})
    if len(draft) > CHAR_LIMIT:
        caps.append({"cap": OVER_LIMIT_CAP, "reason": "Over 280 characters", "detail": f"{len(draft)} characters"})
    score = min([raw] + [c["cap"] for c in caps])
    return {"score": score, "raw": raw, "rubric": rubric, "caps": caps}


def _normalize(text: str) -> str:
    return re.sub(r"\s+", " ", text.strip().strip('"').strip()).lower()


def _fmt(score: Optional[float]) -> str:
    return "unscored" if score is None else f"{score:g}/10"


class State(TypedDict):
    messages: Annotated[list[BaseMessage], add_messages]
    scores: Annotated[list, operator.add]  # one score per critiqued draft (None if unparseable)


def _rounds(state: State):
    """Split the message history into (request, drafts, critique metadata)."""
    msgs = state["messages"]
    drafts = [m.content.strip() for m in msgs if isinstance(m, AIMessage)]
    critiques = [m.additional_kwargs for m in msgs if isinstance(m, HumanMessage) and "critique" in m.additional_kwargs]
    return msgs[0].content, drafts, critiques


def _critic_prompt(request: str, draft: str) -> str:
    """Blind review: the critic sees only the request and this draft, never earlier scores or critiques."""
    n = len(draft)
    limit = f"over the {CHAR_LIMIT} character limit" if n > CHAR_LIMIT else f"within the {CHAR_LIMIT} character limit"
    return f"Original request:\n{request.strip()}\n\nDraft ({n} characters, {limit}):\n{draft}"


def _writer_instruction(critique: str, score: Optional[float], caps: list, mode: str, best_idx: int, best: Optional[float], repeat_of: Optional[int]) -> str:
    capped = "".join(f"; capped at {c['cap']:g} for {c['reason'].lower()}" for c in caps)
    head = f"Critique of your latest draft (scored {_fmt(score)}{capped}):\n\n{critique.strip()}\n\n"
    if mode == REFINE:
        return head + "Revise it: apply the feedback with real changes, not just word swaps. Respond ONLY with the new tweet."
    stalled = (
        f"Your latest draft was identical to Draft {repeat_of}. " if repeat_of
        else "That revision did not beat your best score. "
    )
    return head + (
        f"{stalled}The best so far is Draft {best_idx} at {_fmt(best)}. Don't polish again. "
        "Write a new tweet for the original request that takes a clearly different angle from every previous draft: "
        "a different hook, structure and framing (for example a short story, a sharp question, a bold prediction, a contrast or a list). "
        "Keep only the ideas the critic praised. Respond ONLY with the new tweet."
    )


def build_graph(
    model: str = DEFAULT_MODEL,
    max_rounds: int = MAX_ROUNDS,
    target_score: float = TARGET_SCORE,
    temperature: float = 0.7,
    supports_thinking: bool = False,
    should_stop: Callable[[], bool] = lambda: False,
):
    """Compile the generate -> reflect loop.

    Every draft is critiqued and scored out of 10 by a critic that remembers earlier rounds.
    If a draft sets a new best score the writer refines it; otherwise (no improvement, or an
    identical draft) the writer is told to try a different angle. The loop ends when a draft
    scores >= target_score, after max_rounds drafts, or when should_stop() turns True (user
    pressed "finish now"): a draft being written is completed, a critique is cut short.
    """
    write_chain, explore_chain, critic_chain = build_chains(model, temperature, supports_thinking)

    def generation_node(state: State) -> dict:
        last = state["messages"][-1]
        chain = explore_chain if last.additional_kwargs.get("next_mode") == NEW_ANGLE else write_chain
        response = chain.invoke({"messages": state["messages"]})
        return {"messages": [response]}

    def reflection_node(state: State) -> dict:
        request, drafts, critiques = _rounds(state)
        current = _normalize(drafts[-1])
        repeat_of = next((i for i, d in enumerate(drafts[:-1], start=1) if _normalize(d) == current), None)

        stopped = False
        if repeat_of is not None:
            # Same text as an earlier draft: reuse that grade instead of letting it drift.
            earlier = critiques[repeat_of - 1]
            score, rubric, caps = earlier.get("score"), earlier.get("rubric", {}), earlier.get("caps", [])
            critique = f"Identical to Draft {repeat_of}, so its grade carries over. Nothing was applied from the last critique."
        else:
            critique = ""
            prompt = HumanMessage(content=_critic_prompt(request, drafts[-1]))
            for chunk in critic_chain.stream({"messages": [prompt]}):
                critique += chunk.content
                if should_stop():
                    stopped = True
                    break
            if not stopped:
                critique = clean_critique(critique)
            graded = {"score": None, "rubric": {}, "caps": []} if stopped else grade(critique, drafts[-1])
            score, rubric, caps = graded["score"], graded["rubric"], graded["caps"]

        # Decide how the next draft should be written.
        previous = [c.get("score") for c in critiques if c.get("score") is not None]
        best_prev = max(previous) if previous else None
        new_best = score is not None and (best_prev is None or score > best_prev)
        mode = NEW_ANGLE if repeat_of is not None or (score is not None and not new_best) else REFINE
        scored = [(c.get("score"), i) for i, c in enumerate(critiques, start=1)] + [(score, len(drafts))]
        best, best_idx = max(((s, i) for s, i in scored if s is not None), default=(None, len(drafts)))

        return {
            "messages": [
                HumanMessage(
                    content=_writer_instruction(critique, score, caps, mode, best_idx, best, repeat_of),
                    additional_kwargs={
                        "critique": critique,
                        "score": score,
                        "rubric": rubric,
                        "caps": caps,
                        "stopped": stopped,
                        "repeat_of": repeat_of,
                        "next_mode": mode,
                    },
                )
            ],
            "scores": [score],
        }

    def after_generate(state: State):
        return END if should_stop() else REFLECT

    def after_reflect(state: State):
        scores = state.get("scores", [])
        last = scores[-1] if scores else None
        if should_stop() or (last is not None and last >= target_score) or len(scores) >= max_rounds:
            return END
        return GENERATE

    builder = StateGraph(State)
    builder.add_node(GENERATE, generation_node)
    builder.add_node(REFLECT, reflection_node)
    builder.add_edge(START, GENERATE)
    builder.add_conditional_edges(GENERATE, after_generate, {END: END, REFLECT: REFLECT})
    builder.add_conditional_edges(REFLECT, after_reflect, {END: END, GENERATE: GENERATE})
    return builder.compile()


graph = build_graph()
# graph.get_graph().print_ascii()
# graph.get_graph().draw_mermaid_png(output_file_path = "flow.png")

if __name__ == "__main__":
    print("Main Function running ...")

    inputs = HumanMessage(content="""
            Write a sharp, punchy tweet calling out top AI labs for excessive fear-mongering around AI existential risk. 

            Key points to hit:
            - The models currently being released pose no serious threat to national or global safety.
            - Dramatic "doomer" warnings feel like marketing hype and clout-chasing rather than genuine safety concern.
            - Labs should drop the theatrics and focus on shipping better, more reliable model releases instead.

            Tone: Direct, confident, slightly contrarian, and written for tech Twitter—avoid generic hashtags or cringe buzzwords.
            """)


    draft_num = 0
    critique_num = 0
    mode = FIRST

    for step in graph.stream({"messages": [inputs]}, stream_mode="updates"):
        for node_name, update in step.items():
            msg = update["messages"][-1]
            if node_name == GENERATE:
                draft_num += 1
                print(f"\n{'=' * 20} TWEET DRAFT #{draft_num} ({mode}) {'=' * 20}")
            else:
                critique_num += 1
                score = msg.additional_kwargs.get("score")
                label = f"{score:g}/10" if score is not None else "no score"
                print(f"\n{'=' * 20} REFLECTION CRITIQUE #{critique_num} ({label}) {'=' * 20}")
                mode = msg.additional_kwargs.get("next_mode", REFINE)
            text = msg.additional_kwargs.get("critique", msg.content) if node_name == REFLECT else msg.content
            print(text if text.strip() else f"[EMPTY] {msg.additional_kwargs}")


