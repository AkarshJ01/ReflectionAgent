# ReflectionAgent

A LangGraph agent that writes a tweet, critiques it, and rewrites it in a loop (generate → reflect → generate …), running on local Ollama models.

## Web interface

```bash
uv run uvicorn server:app --reload
# open http://127.0.0.1:8000
```

- Layout: chat history on the left, the tweet and reflection trace in the center, prompt and settings on the right.
- **Chats are saved** to `data/reflection.db` (SQLite, git-ignored): every prompt, its settings, each draft and critique, and the outcome. Start a **New chat** for a new prompt, or generate again inside a chat to add another run and page between runs.
- Tweets are written in **plain, everyday language** under 280 characters.
- Type what the tweet should be about and pick any installed Ollama model.
- **Self-stopping loop:** the critic scores every draft out of 10. The loop stops as soon as a draft clears the target score (default 9+). **Max rounds** is a safety cap; if it's reached, the best-scoring draft is used.
- **Blind rubric critic:** the critic sees only the request and the current draft (no earlier scores or critiques), and scores four fixed dimensions with a one-line reason each: **Hook, Specificity, Logic, Voice**. The overall score is computed in code (the average), and hard caps are applied in code: **vague filler** or a **logic slip** caps a draft at 7, going **over 280 characters** caps it at 6. If the critic's own fixes call something vague, that counts as vague filler. Fixes must diagnose, not prescribe: example wording the critic slips in ("e.g.", "such as") is stripped.
- **The writer explores:** if a draft sets a new best score, the next round refines it. If it doesn't (or it's a repeat), the next round writes a new angle with a different hook and structure, at a higher temperature. Each draft is tagged `refine` or `new angle` and shows its score change.
- **Copy trace** copies the prompt, settings, every draft and critique, and the outcome as plain text.
- **Finish now** (or Esc) ends the loop early but still gives you a complete tweet: a draft being written is finished, a critique in progress is cut short. Press again to cancel outright.
- The **live reflection timeline** streams every draft and critique, with scores. Click any draft to use it instead, edit it in place, copy it, or open it in X's composer.

## CLI

```bash
uv run python main.py
```
