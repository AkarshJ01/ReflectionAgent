from langchain_core.prompts import ChatPromptTemplate, MessagesPlaceholder
from langchain_ollama import ChatOllama

DEFAULT_MODEL = "gemma4:12b-it-q4_K_M"
CRITIC_TEMPERATURE = 0.3   # low, so the same draft gets (about) the same score
EXPLORE_BOOST = 0.3        # extra temperature when the writer is told to try a new angle


reflectionPrompt = ChatPromptTemplate.from_messages(
    [
        (
            "system",
            "You are a sharp, demanding editor grading one tweet. You see only the original request and this single draft: "
            "judge it on its own merits.\n\n"
            "Score it on four dimensions, each 0-10, each with a one-sentence reason that quotes or points at specific words in the draft:\n"
            "- Hook: does the first line make someone stop scrolling?\n"
            "- Specificity: concrete details, examples, numbers or images instead of vague generalities.\n"
            "- Logic: every claim is true and each sentence follows from the last. No contradictions, overstatements or leaps.\n"
            "- Voice: sounds like a real person in plain, everyday English anyone can follow. "
            "No jargon, acronyms, buzzwords or AI cliches (such as 'game-changer', 'in today's world', 'let that sink in', 'unlock', 'secret sauce').\n\n"
            "Then check two hard flags:\n"
            "- Vague filler: phrases that sound meaningful but say nothing concrete (such as 'real-world chaos', 'weird slang', 'messy inputs', 'take it to the next level').\n"
            "- Logic slip: any false claim, contradiction, or conclusion that doesn't follow.\n\n"
            "Reply in exactly this format and nothing else:\n"
            "Hook: N/10 — reason\n"
            "Specificity: N/10 — reason\n"
            "Logic: N/10 — reason\n"
            "Voice: N/10 — reason\n"
            "Vague filler: yes or no — quote the phrase(s) if yes\n"
            "Logic slip: yes or no — quote the problem if yes\n"
            "Fixes:\n"
            "- 2 or 3 bullets\n\n"
            "Rules for Fixes: diagnose, don't prescribe. Quote the words in the draft that cause each problem and describe what kind of change "
            "would fix it, for example: \"Too abstract: replace 'messy sentences' with one concrete example of a weird user input.\" "
            "Never write replacement words, phrases, slogans, hashtags or buzzwords for the writer to use, not even as examples "
            "after 'e.g.', 'such as' or 'like', and never rewrite the tweet.\n"
            "Be consistent: if any reason or fix calls a phrase vague, abstract, broad or generic, Vague filler must be yes and quote it; "
            "if any reason or fix points out something untrue or a leap, Logic slip must be yes.\n"
            "If the draft is over the character limit you are told about, the first fix is to cut it down.\n\n"
            "Be tough: 9 or 10 on a dimension means you cannot find anything to improve. Most first drafts land between 5 and 7 on each.",
        ),
        MessagesPlaceholder(variable_name="messages")
    ]
)

generationPrompt = ChatPromptTemplate.from_messages(
    [
        (
            "system",
            "You are a viral Twitter influencer tasked to write excellent Twitter posts. "
            "Generate the best tweet possible for the user's request.\n\n"
            "Write in plain, simple, everyday English that anyone can understand on the first read: "
            "short common words, short sentences, no jargon, no acronyms, no buzzwords. "
            "If the topic is technical, explain it the way you would to a smart friend who doesn't work in tech. "
            "Sound like a real person talking, not a brand or a whitepaper. "
            "Keep every tweet under 280 characters, including spaces and line breaks.\n\n"
            "When you are given critique or asked for a new angle, respond ONLY with the single new tweet—no intro, no commentary, no quotes around it.",
        ),
        MessagesPlaceholder (variable_name = "messages")
    ]
)


def _llm(model: str, temperature: float, supports_thinking: bool, max_tokens: int) -> ChatOllama:
    kwargs = {
        "model": model,
        "temperature": temperature,
        "num_ctx": 4096,
        "num_predict": max_tokens,   # hard stop if a small model falls into a repetition loop
        "repeat_penalty": 1.1,
    }
    if supports_thinking:
        # Thinking models can otherwise return an empty `content` with all text in reasoning.
        kwargs["reasoning"] = False
    return ChatOllama(**kwargs)


def build_chains(model: str = DEFAULT_MODEL, temperature: float = 0.7, supports_thinking: bool = False):
    """Return (write_chain, explore_chain, critic_chain) bound to the given Ollama model.

    explore_chain is the writer at a higher temperature, used when it's asked for a different angle.
    """
    write = generationPrompt | _llm(model, temperature, supports_thinking, 300)
    explore = generationPrompt | _llm(model, min(temperature + EXPLORE_BOOST, 1.5), supports_thinking, 300)
    critic = reflectionPrompt | _llm(model, CRITIC_TEMPERATURE, supports_thinking, 500)
    return write, explore, critic
