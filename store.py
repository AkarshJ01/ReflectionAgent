"""Chat history, kept in a local SQLite file (data/reflection.db).

A chat holds one or more runs. A run is one prompt sent through the agent loop:
its settings, every finished draft/critique step, and the outcome.
"""
import json
import sqlite3
import time
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Optional

DB_PATH = Path(__file__).parent / "data" / "reflection.db"

_SCHEMA = """
CREATE TABLE IF NOT EXISTS chats (
    id          TEXT PRIMARY KEY,
    title       TEXT NOT NULL,
    created_at  REAL NOT NULL,
    updated_at  REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
    id          TEXT PRIMARY KEY,
    chat_id     TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    prompt      TEXT NOT NULL,
    settings    TEXT NOT NULL,          -- JSON: model, target_score, max_rounds, temperature
    steps       TEXT NOT NULL,          -- JSON list of finished draft/critique steps
    outcome     TEXT,                   -- JSON: reason, final, score (null until the loop ends)
    status      TEXT NOT NULL,          -- running | done | stopped | error
    created_at  REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS runs_by_chat ON runs(chat_id, created_at);
"""


@contextmanager
def _db():
    DB_PATH.parent.mkdir(exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def init() -> None:
    with _db() as conn:
        conn.executescript(_SCHEMA)
        # A server restart kills any loop that was mid-run.
        conn.execute("UPDATE runs SET status = 'stopped' WHERE status = 'running'")


def make_title(prompt: str, limit: int = 48) -> str:
    text = " ".join(prompt.split())
    if len(text) <= limit:
        return text
    cut = text[:limit].rsplit(" ", 1)[0]
    return cut.rstrip(",.;:—-") + "…"


def create_chat(title: str) -> dict:
    now = time.time()
    chat = {"id": uuid.uuid4().hex, "title": title, "created_at": now, "updated_at": now}
    with _db() as conn:
        conn.execute("INSERT INTO chats VALUES (:id, :title, :created_at, :updated_at)", chat)
    return chat


def delete_chat(chat_id: str) -> bool:
    with _db() as conn:
        return conn.execute("DELETE FROM chats WHERE id = ?", (chat_id,)).rowcount > 0


def create_run(chat_id: str, prompt: str, settings: dict) -> str:
    run_id = uuid.uuid4().hex
    now = time.time()
    with _db() as conn:
        conn.execute(
            "INSERT INTO runs VALUES (?, ?, ?, ?, '[]', NULL, 'running', ?)",
            (run_id, chat_id, prompt, json.dumps(settings), now),
        )
        conn.execute("UPDATE chats SET updated_at = ? WHERE id = ?", (now, chat_id))
    return run_id


def save_run(run_id: str, steps: list, status: str, outcome: Optional[dict] = None) -> None:
    with _db() as conn:
        conn.execute(
            "UPDATE runs SET steps = ?, status = ?, outcome = ? WHERE id = ?",
            (json.dumps(steps), status, json.dumps(outcome) if outcome else None, run_id),
        )


def _run_dict(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "prompt": row["prompt"],
        "settings": json.loads(row["settings"]),
        "steps": json.loads(row["steps"]),
        "outcome": json.loads(row["outcome"]) if row["outcome"] else None,
        "status": row["status"],
        "created_at": row["created_at"],
    }


def _final_tweet(run: dict) -> Optional[dict]:
    drafts = {s["index"]: s for s in run["steps"] if s["node"] == "generate"}
    if not drafts:
        return None
    index = (run["outcome"] or {}).get("final") or max(drafts)
    scores = {s["index"]: s.get("score") for s in run["steps"] if s["node"] == "reflect"}
    return {"text": drafts[index]["content"], "score": scores.get(index)}


def get_chat(chat_id: str) -> Optional[dict]:
    with _db() as conn:
        chat = conn.execute("SELECT * FROM chats WHERE id = ?", (chat_id,)).fetchone()
        if chat is None:
            return None
        runs = conn.execute("SELECT * FROM runs WHERE chat_id = ? ORDER BY created_at", (chat_id,)).fetchall()
    return {**dict(chat), "runs": [_run_dict(r) for r in runs]}


def list_chats() -> list:
    """Every chat, newest activity first, with its latest final tweet as a preview."""
    with _db() as conn:
        chats = conn.execute("SELECT * FROM chats ORDER BY updated_at DESC").fetchall()
        latest = {
            r["chat_id"]: _run_dict(r)
            for r in conn.execute(
                "SELECT * FROM runs r WHERE created_at = (SELECT MAX(created_at) FROM runs WHERE chat_id = r.chat_id)"
            )
        }
        counts = dict(conn.execute("SELECT chat_id, COUNT(*) FROM runs GROUP BY chat_id").fetchall())
    out = []
    for c in chats:
        run = latest.get(c["id"])
        final = _final_tweet(run) if run else None
        out.append({**dict(c), "runs": counts.get(c["id"], 0), "preview": final and final["text"], "score": final and final["score"]})
    return out
