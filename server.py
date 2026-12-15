"""Web interface for the reflection agent.

Run:  uv run uvicorn server:app --reload
Open: http://127.0.0.1:8000
"""
import json
import threading
import uuid
from pathlib import Path
from typing import Dict, Iterator, Optional

import ollama
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from langchain_core.messages import AIMessageChunk, HumanMessage
from pydantic import BaseModel, Field

import store
from chain import DEFAULT_MODEL
from main import FIRST, GENERATE, MAX_ROUNDS, REFINE, REFLECT, TARGET_SCORE, build_graph

WEB_DIR = Path(__file__).parent / "web"

app = FastAPI(title="Reflection Agent")
store.init()


@app.middleware("http")
async def no_stale_frontend(request, call_next):
    """Make the browser revalidate the page and its assets, so an old app.js never runs against new HTML."""
    response = await call_next(request)
    if request.url.path == "/" or request.url.path.startswith("/static"):
        response.headers["Cache-Control"] = "no-cache"
    return response


def _installed_models() -> list:
    try:
        resp = ollama.list()
    except Exception as exc:  # Ollama not running
        raise HTTPException(503, f"Could not reach Ollama: {exc}")
    models = []
    for m in resp.models:
        details = m.details
        models.append(
            {
                "name": m.model,
                "size": details.parameter_size if details else None,
                "family": details.family if details else None,
            }
        )
    return models


def _supports_thinking(model: str) -> bool:
    try:
        return "thinking" in (ollama.show(model).capabilities or [])
    except Exception:
        return False


@app.get("/api/models")
def list_models():
    models = _installed_models()
    names = [m["name"] for m in models]
    default = DEFAULT_MODEL if DEFAULT_MODEL in names else (names[0] if names else None)
    return {"models": models, "default": default}


class GenerateRequest(BaseModel):
    prompt: str = Field(..., min_length=1, max_length=4000)
    model: str = DEFAULT_MODEL
    max_rounds: int = Field(MAX_ROUNDS, ge=1, le=8)
    target_score: float = Field(TARGET_SCORE, ge=1, le=10)
    temperature: float = Field(0.7, ge=0.0, le=1.5)
    chat_id: Optional[str] = None  # add the run to this chat; omitted = start a new chat


# run id -> Event set when the user asks the loop to finish early
_runs: Dict[str, threading.Event] = {}


def _sse(event: dict) -> str:
    return f"data: {json.dumps(event)}\n\n"


def _pick_final(scores: Dict[int, Optional[float]], drafts: int, reason: str, repeats: set) -> int:
    """Which draft to hand back: the latest one, unless the cap was hit — then the best scored.

    Ties go to the newest draft that isn't a repeat of an earlier one (it's the most revised).
    """
    if reason != "max_rounds" or not scores:
        return drafts
    return max(scores, key=lambda i: (scores[i] if scores[i] is not None else -1, i not in repeats, i))


def _run(req: GenerateRequest, run_id: str, stop: threading.Event, chat: dict, saved_run: str) -> Iterator[str]:
    graph = build_graph(
        model=req.model,
        max_rounds=req.max_rounds,
        target_score=req.target_score,
        temperature=req.temperature,
        supports_thinking=_supports_thinking(req.model),
        should_stop=stop.is_set,
    )
    counts = {GENERATE: 0, REFLECT: 0}
    scores: Dict[int, Optional[float]] = {}  # draft index -> critic score
    repeats: set = set()  # drafts identical to an earlier one
    active = None  # node currently streaming tokens
    next_mode = FIRST  # how the upcoming draft is being written
    steps: list = []    # finished steps, saved to the chat as they land
    status = "running"

    def start(node: str) -> str:
        counts[node] += 1
        event = {"type": "start", "node": node, "index": counts[node]}
        if node == GENERATE:
            event["mode"] = next_mode
        return _sse(event)

    try:
        yield _sse({"type": "run", "id": run_id})
        yield _sse({"type": "chat", "id": chat["id"], "title": chat["title"], "run": saved_run})
        stream = graph.stream(
            {"messages": [HumanMessage(content=req.prompt)], "scores": []},
            stream_mode=["messages", "updates"],
        )
        for mode, payload in stream:
            if mode == "messages":
                chunk, meta = payload
                node = meta.get("langgraph_node")
                if not isinstance(chunk, AIMessageChunk) or node not in counts:
                    continue
                if active != node:
                    active = node
                    yield start(node)
                if chunk.content:
                    yield _sse({"type": "token", "node": node, "index": counts[node], "text": chunk.content})
            else:  # "updates": a node finished
                for node, update in payload.items():
                    if node not in counts:
                        continue
                    if active != node:  # node produced no streamed tokens
                        yield start(node)
                    active = None
                    msg = update["messages"][-1]
                    event = {"type": "done", "node": node, "index": counts[node]}
                    if node == REFLECT:
                        extra = msg.additional_kwargs
                        scores[counts[node]] = extra.get("score")
                        if extra.get("repeat_of"):
                            repeats.add(counts[node])
                        next_mode = extra.get("next_mode", REFINE)
                        event.update(
                            content=extra["critique"].strip(),
                            score=extra.get("score"),
                            stopped=extra.get("stopped", False),
                            repeat_of=extra.get("repeat_of"),
                            rubric=extra.get("rubric", {}),
                            caps=extra.get("caps", []),
                            next_mode=next_mode,
                        )
                    else:
                        event.update(content=msg.content.strip(), mode=next_mode)
                    steps.append({k: v for k, v in event.items() if k != "type"})
                    store.save_run(saved_run, steps, status)
                    yield _sse(event)

        drafts = counts[GENERATE]
        last = scores.get(drafts)
        if stop.is_set():
            reason = "user"
        elif last is not None and last >= req.target_score:
            reason = "passed"
        else:
            reason = "max_rounds"
        final = _pick_final(scores, drafts, reason, repeats)
        outcome = {"reason": reason, "final": final, "score": scores.get(final)}
        status = "done"
        store.save_run(saved_run, steps, status, outcome)
        yield _sse({"type": "end", **outcome})
    except Exception as exc:
        status = "error"
        store.save_run(saved_run, steps, status)
        yield _sse({"type": "error", "message": str(exc)})
    finally:
        if status == "running":  # client went away (hard cancel) mid-loop
            store.save_run(saved_run, steps, "stopped")
        _runs.pop(run_id, None)


@app.post("/api/generate")
def generate(req: GenerateRequest):
    if req.model not in {m["name"] for m in _installed_models()}:
        raise HTTPException(400, f"Model '{req.model}' is not installed in Ollama")
    if req.chat_id:
        chat = store.get_chat(req.chat_id)
        if chat is None:
            raise HTTPException(404, "Chat not found")
    else:
        chat = store.create_chat(store.make_title(req.prompt))
    settings = {"model": req.model, "target_score": req.target_score, "max_rounds": req.max_rounds, "temperature": req.temperature}
    saved_run = store.create_run(chat["id"], req.prompt, settings)

    run_id = uuid.uuid4().hex
    stop = _runs[run_id] = threading.Event()
    return StreamingResponse(
        _run(req, run_id, stop, chat, saved_run),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.post("/api/runs/{run_id}/finish")
def finish(run_id: str):
    """Ask a running loop to wrap up: the current draft completes, a running critique is cut short."""
    stop = _runs.get(run_id)
    if stop is None:
        raise HTTPException(404, "Run not found or already finished")
    stop.set()
    return {"ok": True}


@app.get("/api/chats")
def list_chats():
    return {"chats": store.list_chats()}


@app.get("/api/chats/{chat_id}")
def get_chat(chat_id: str):
    chat = store.get_chat(chat_id)
    if chat is None:
        raise HTTPException(404, "Chat not found")
    return chat


@app.delete("/api/chats/{chat_id}")
def delete_chat(chat_id: str):
    if not store.delete_chat(chat_id):
        raise HTTPException(404, "Chat not found")
    return {"ok": True}


@app.get("/")
def index():
    return FileResponse(WEB_DIR / "index.html")


app.mount("/static", StaticFiles(directory=WEB_DIR), name="static")
