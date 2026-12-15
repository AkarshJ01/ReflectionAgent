const $ = (id) => document.getElementById(id);
const LIMIT = 280;
const RING = 2 * Math.PI * 8;
const EMPTY_TEXT = "Your finished tweet will appear here.";

const EXAMPLES = [
  ["Small teams", "A punchy take on why small teams ship faster than big ones. Confident, no hashtags."],
  ["Local LLMs", "Why running LLMs locally is underrated for developers. Practical, slightly contrarian."],
  ["Launch", "Announce that I just shipped my first open-source project after 3 months of nights and weekends. Humble but excited."],
];

const state = {
  maxRounds: Number(localStorage.getItem("maxRounds") ?? 5),
  target: Number(localStorage.getItem("target") ?? 9),
  model: null,
  models: [],
  drafts: [],          // final text of each draft, by index-1
  selected: null,      // selected draft index (1-based)
  scores: {},          // draft index -> critic score
  finalIndex: null,    // draft the agent handed back
  runId: null,
  controller: null,
  running: false,
  finishing: false,
  chat: null,          // { id, title, runs } of the open chat, null for a new one
  runIndex: 0,         // which of the chat's runs is on screen
  replaying: false,    // rebuilding a saved run (skip scroll animations)
};

const fmtScore = (n) => `${Number.isInteger(n) ? n : n.toFixed(1)}/10`;
const pad = (n) => String(n).padStart(2, "0");
const charCount = (text) => [...text].length;
const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/* ---------------- Composer controls ---------------- */

function initExamples() {
  for (const [label, text] of EXAMPLES) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip";
    b.textContent = label;
    b.onclick = () => { $("prompt").value = text; $("prompt").focus(); };
    $("examples").append(b);
  }
}

function initSegmented(id, key, render) {
  $(id).addEventListener("click", (e) => {
    const v = e.target.dataset?.v;
    if (v === undefined || state.running) return;
    state[key] = Number(v);
    localStorage.setItem(key, v);
    render();
  });
}

function renderLoopControls() {
  for (const b of $("target").children) b.setAttribute("aria-checked", String(Number(b.dataset.v) === state.target));
  for (const b of $("rounds").children) b.setAttribute("aria-checked", String(Number(b.dataset.v) === state.maxRounds));
  const t = state.target === 10 ? "10/10" : `${state.target}+/10`;
  $("target-hint").textContent = t;
  $("rounds-hint").textContent = `up to ${state.maxRounds} drafts`;
  $("pipeline-note").innerHTML =
    `The critic scores every draft. The loop stops once a draft scores <span class="mono">${t}</span>, ` +
    `or after <span class="mono">${state.maxRounds}</span> rounds (then the best draft wins). You can finish early at any time.`;
}

function initLoopControls() {
  initSegmented("target", "target", renderLoopControls);
  initSegmented("rounds", "maxRounds", renderLoopControls);
  renderLoopControls();
}

function renderTemperature() {
  const t = $("temperature");
  $("temp-val").textContent = Number(t.value).toFixed(1);
  t.style.setProperty("--p", `${(t.value / t.max) * 100}%`);
}

function initTemperature() {
  const t = $("temperature");
  t.value = localStorage.getItem("temperature") ?? "0.7";
  t.oninput = () => { localStorage.setItem("temperature", t.value); renderTemperature(); };
  renderTemperature();
}

/* ---------------- Model picker ---------------- */

function splitModelName(name) {
  const i = name.lastIndexOf("/");
  return i === -1 ? { org: null, short: name } : { org: name.slice(0, i), short: name.slice(i + 1) };
}

const picker = {
  active: -1,
  get open() { return !$("picker-menu").hidden; },

  render() {
    const menu = $("picker-menu");
    menu.innerHTML = "";
    state.models.forEach((m, i) => {
      const { org, short } = splitModelName(m.name);
      const li = document.createElement("li");
      li.className = "picker-option";
      li.setAttribute("role", "option");
      li.id = `opt-${i}`;
      li.setAttribute("aria-selected", String(m.name === state.model));
      li.innerHTML = `
        <svg class="check" viewBox="0 0 16 16" width="14" height="14"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
        <span style="min-width:0"><span class="opt-name">${escapeHtml(short)}</span>${org ? `<span class="opt-org">${escapeHtml(org)}</span>` : ""}</span>
        <span class="opt-size">${escapeHtml(m.size || "")}</span>`;
      li.onmousemove = () => this.setActive(i);
      li.onclick = () => this.choose(i);
      menu.append(li);
    });
  },

  setValue(name) {
    state.model = name;
    localStorage.setItem("model", name);
    $("picker-value").textContent = splitModelName(name).short;
    $("picker-trigger").title = name;
  },

  setActive(i) {
    this.active = i;
    [...$("picker-menu").children].forEach((li, j) => li.classList.toggle("active", j === i));
    $("picker-menu").children[i]?.scrollIntoView({ block: "nearest" });
  },

  toggle(force) {
    const open = force ?? !this.open;
    if (open && $("picker-trigger").disabled) return;
    $("picker-menu").hidden = !open;
    $("picker-trigger").setAttribute("aria-expanded", String(open));
    if (open) {
      this.render();
      this.setActive(Math.max(0, state.models.findIndex((m) => m.name === state.model)));
      $("picker-menu").focus();
    }
  },

  choose(i) {
    this.setValue(state.models[i].name);
    this.toggle(false);
    $("picker-trigger").focus();
  },

  init() {
    $("picker-trigger").onclick = () => this.toggle();
    $("picker-trigger").addEventListener("keydown", (e) => {
      if (["ArrowDown", "ArrowUp"].includes(e.key)) { e.preventDefault(); this.toggle(true); }
    });
    $("picker-menu").addEventListener("keydown", (e) => {
      const n = state.models.length;
      if (e.key === "ArrowDown") { e.preventDefault(); this.setActive((this.active + 1) % n); }
      else if (e.key === "ArrowUp") { e.preventDefault(); this.setActive((this.active - 1 + n) % n); }
      else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); this.choose(this.active); }
      else if (e.key === "Escape" || e.key === "Tab") { this.toggle(false); $("picker-trigger").focus(); }
    });
    document.addEventListener("mousedown", (e) => {
      if (this.open && !$("picker").contains(e.target)) this.toggle(false);
    });
  },
};

async function loadModels() {
  const status = $("ollama-status");
  const setStatus = (cls, text) => { status.className = `status ${cls}`; status.querySelector("span").textContent = text; };
  try {
    const res = await fetch("/api/models");
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || res.statusText);
    if (!data.models.length) throw new Error("No models installed. Run `ollama pull <model>` and reload.");

    state.models = data.models;
    const saved = localStorage.getItem("model");
    picker.setValue(data.models.some((m) => m.name === saved) ? saved : data.default);
    $("picker-trigger").disabled = false;
    setStatus("ok", `Ollama · ${data.models.length} model${data.models.length > 1 ? "s" : ""}`);
  } catch (err) {
    $("picker-value").textContent = "No models";
    setStatus("bad", "Ollama offline");
    showError(err.message);
  }
}

/* ---------------- Tweet preview ---------------- */

function setPreview(text, { streaming = false } = {}) {
  const el = $("tweet-text");
  const empty = !text && !streaming;
  el.textContent = empty ? EMPTY_TEXT : text;
  el.classList.toggle("is-empty", empty);
  el.classList.toggle("caret", streaming);
  updateCounter(empty ? "" : text);

  const ready = Boolean(text) && !streaming;
  $("copy").disabled = !ready;
  $("edit").disabled = !ready;
  $("post").classList.toggle("disabled", !ready);
  $("post").setAttribute("aria-disabled", String(!ready));
  $("post").tabIndex = ready ? 0 : -1;
  if (ready) $("post").href = `https://x.com/intent/post?text=${encodeURIComponent(text)}`;
  else $("post").removeAttribute("href");
}

function updateCounter(text) {
  const n = charCount(text || "");
  $("count").textContent = n;
  $("ring").style.strokeDashoffset = RING * (1 - Math.min(n / LIMIT, 1));
  $("counter").classList.toggle("warn", n > LIMIT - 20 && n <= LIMIT);
  $("counter").classList.toggle("over", n > LIMIT);
}

function selectDraft(index) {
  if (state.running || !state.drafts[index - 1]) return;
  stopEditing();
  state.selected = index;
  const isFinal = index === state.finalIndex;
  const score = state.scores[index];
  setPreview(state.drafts[index - 1]);
  $("result-label").textContent = isFinal ? "Final tweet" : "Selected draft";
  $("result-source").hidden = false;
  $("result-source").textContent = [`draft ${pad(index)}`, score != null && fmtScore(score), isFinal && "final"].filter(Boolean).join(" · ");
  document.querySelectorAll(".step.draft").forEach((li) => {
    const on = Number(li.dataset.index) === index;
    li.classList.toggle("selected", on);
    const use = li.querySelector(".use");
    if (use) use.textContent = on ? "In use" : "Use this draft";
  });
}

function stopEditing() {
  const el = $("tweet-text");
  if (el.contentEditable !== "true") return;
  el.contentEditable = "false";
  $("edit").textContent = "Edit";
  setPreview(el.innerText.trim());
}

$("edit").onclick = () => {
  const el = $("tweet-text");
  if (el.contentEditable === "true") return stopEditing();
  el.contentEditable = "true";
  $("edit").textContent = "Done";
  $("result-source").hidden = false;
  $("result-source").textContent = "edited";
  el.focus();
  document.getSelection().selectAllChildren(el);
  document.getSelection().collapseToEnd();
};

$("tweet-text").addEventListener("input", (e) => {
  const text = e.target.innerText;
  updateCounter(text);
  $("post").href = `https://x.com/intent/post?text=${encodeURIComponent(text.trim())}`;
});

$("copy").onclick = async () => {
  await navigator.clipboard.writeText($("tweet-text").innerText.trim());
  $("copy").textContent = "Copied";
  setTimeout(() => ($("copy").textContent = "Copy"), 1400);
};

/* ---------------- Reflection trace ---------------- */

const DIM_RE = /^[\s*\-•#]*\**\s*(hook|specificity|logic|voice)\s*\**\s*:?\s*\**\s*(\d+(?:\.\d+)?)\s*\/\s*10\s*\**\s*[—–\-:]*\s*(.*)$/i;
const FLAG_RE = /^[\s*\-•#]*\**\s*(vague filler|logic slip)\s*\**\s*:?\s*\**\s*(yes|no)\b\s*\**\s*[—–\-:]*\s*(.*)$/i;

// Critiques come back as a rubric (one line per dimension, two yes/no flags) and then
// light-markdown fixes. Render the rubric as a scorecard and the rest as bullets.
// `caps` are the caps the server actually applied; while streaming we show raised flags instead.
function renderCritique(text, caps) {
  const inline = (s) => escapeHtml(s).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  const dims = [];
  const flags = [];
  const out = [];
  let list = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || (!out.length && /^here(?:'s| is)\b.*:$/i.test(line))) continue;
    const dim = line.match(DIM_RE);
    if (dim) { dims.push({ name: dim[1], score: Number(dim[2]), reason: dim[3] }); continue; }
    const flag = line.match(FLAG_RE);
    if (flag) { if (flag[2].toLowerCase() === "yes") flags.push({ reason: flag[1], detail: flag[3] }); continue; }
    if (/^[*_#\s]*fixes\b\W*$/i.test(line)) continue;
    if (/^[*_#\s]*score\b/i.test(line)) continue;
    if (/^[*\-•\s]*\**progress:?\**:?\s*n\/?a\b/i.test(line)) continue;
    const bullet = line.match(/^(?:[*\-•]|\d+\.)\s+(.*)$/);
    if (bullet) {
      if (!list) { out.push("<ul>"); list = true; }
      out.push(`<li>${inline(bullet[1])}</li>`);
    } else {
      if (list) { out.push("</ul>"); list = false; }
      out.push(`<p>${inline(line)}</p>`);
    }
  }
  if (list) out.push("</ul>");

  const tone = (n) => (n >= 9 ? "hi" : n <= 6 ? "lo" : "");
  const card = dims.length
    ? `<div class="rubric">${dims.map((d) => `
        <span class="r-name">${escapeHtml(d.name[0].toUpperCase() + d.name.slice(1).toLowerCase())}</span>
        <span class="r-score mono ${tone(d.score)}">${d.score}</span>
        <span class="r-why">${inline(d.reason)}</span>`).join("")}</div>`
    : "";
  const shown = caps ?? flags.map((f) => ({ cap: null, reason: f.reason, detail: f.detail }));
  const capHtml = shown.length
    ? `<div class="caps">${shown.map((c) => `<span class="cap">${c.cap != null ? `capped at <span class="mono">${c.cap}</span> · ` : ""}${escapeHtml(c.reason.toLowerCase())}${c.detail ? `: ${escapeHtml(c.detail)}` : ""}</span>`).join("")}</div>`
    : "";
  const fixes = out.length ? `<div class="fixes-label">Fixes</div>${out.join("")}` : "";
  return card + capHtml + (dims.length ? fixes : out.join(""));
}

function addStep(node, index, mode) {
  $("pipeline").hidden = true;
  document.querySelectorAll(".step.running").forEach((s) => s.classList.remove("running"));

  const kind = node === "generate" ? "draft" : "critique";
  const li = document.createElement("li");
  li.className = `step ${kind} running`;
  li.dataset.index = index;
  if (mode) li.dataset.mode = mode;
  li.innerHTML = `
    <div class="marker"><i></i></div>
    <div class="card">
      <div class="card-head">
        <span class="badge">${kind === "draft" ? "D" : "C"}${pad(index)}</span>
        <span class="kind">${kind === "draft" ? `Draft ${index}` : `Critique ${index}`}</span>
        ${kind === "draft" && mode && mode !== "first" ? `<span class="mode ${mode}">${mode === "new_angle" ? "new angle" : "refine"}</span>` : ""}
        <span class="final-tag" hidden>Final</span>
        <span class="score" hidden></span>
        <span class="delta" hidden></span>
        <span class="spacer"></span>
        <span class="live">${kind === "draft" ? "writing" : "reviewing"}</span>
        <span class="chars" hidden></span>
        ${kind === "draft" ? '<button type="button" class="use" hidden>Use this draft</button>' : ""}
      </div>
      <div class="card-body"></div>
    </div>`;
  li.querySelector(".use")?.addEventListener("click", () => selectDraft(index));
  $("timeline").append(li);
  if (!state.replaying) li.scrollIntoView({ block: "nearest", behavior: "smooth" });
  return li;
}

const stepEl = (node, index) => document.querySelector(`.step.${node === "generate" ? "draft" : "critique"}[data-index="${index}"]`);

function setStepText(li, node, text) {
  const body = li.querySelector(".card-body");
  if (node === "generate") body.textContent = text;
  else body.innerHTML = renderCritique(text, li._caps);
  li.dataset.raw = text;
}

function finishStep(node, index, content) {
  const li = stepEl(node, index) || addStep(node, index);
  li.classList.remove("running");
  li.classList.add("done");
  li.querySelector(".live").remove();
  setStepText(li, node, content);
  if (node === "generate") {
    const n = charCount(content);
    const chars = li.querySelector(".chars");
    chars.textContent = `${n}/${LIMIT}`;
    chars.classList.toggle("over", n > LIMIT);
    chars.hidden = false;
    li.querySelector(".use").hidden = false;
    state.drafts[index - 1] = content;
  }
}

function showScore(li, score) {
  const chip = li?.querySelector(".score");
  if (!chip || score == null) return;
  chip.textContent = fmtScore(score);
  chip.classList.toggle("pass", score >= state.target);
  chip.classList.toggle("low", score < state.target - 2);
  chip.hidden = false;
}

function finishCritique(index, ev) {
  const li = stepEl("reflect", index);
  if (ev.stopped) {
    li.querySelector(".spacer").insertAdjacentHTML("afterend", '<span class="stopped-note">cut short</span>');
    return;
  }
  state.scores[index] = ev.score;
  li.dataset.score = ev.score ?? "";
  li._caps = ev.caps ?? [];
  setStepText(li, "reflect", li.dataset.raw || "");
  showScore(li, ev.score);
  const draft = stepEl("generate", index);
  showScore(draft, ev.score);
  if (ev.repeat_of) {
    li.querySelector(".spacer").insertAdjacentHTML("afterend", `<span class="repeat-note">repeat of D${pad(ev.repeat_of)}</span>`);
  }
  // Score change vs the previous draft, so you can see whether a revision actually helped.
  const prev = state.scores[index - 1];
  if (draft && ev.score != null && prev != null) {
    const d = ev.score - prev;
    const delta = draft.querySelector(".delta");
    delta.textContent = d === 0 ? "±0" : `${d > 0 ? "↑" : "↓"}${Math.abs(d).toFixed(1).replace(/\.0$/, "")}`;
    delta.className = `delta ${d > 0 ? "up" : d < 0 ? "down" : ""}`;
    delta.title = `vs draft ${index - 1}`;
    delta.hidden = false;
  }
}

// Plain-text transcript of the whole run: settings, every draft and critique, and the outcome.
function traceText() {
  const MODE = { first: "first draft", refine: "refine", new_angle: "new angle" };
  const lines = [
    "REFLECTION AGENT TRACE",
    `Prompt: ${$("prompt").value.trim()}`,
    `Model: ${state.model} · stop at ${state.target === 10 ? "10" : state.target + "+"}/10 · max ${state.maxRounds} rounds · creativity ${Number($("temperature").value).toFixed(1)}`,
    "",
  ];
  for (const li of $("timeline").children) {
    const i = Number(li.dataset.index);
    const raw = (li.dataset.raw || "").trim();
    if (li.classList.contains("draft")) {
      const score = state.scores[i];
      const bits = [MODE[li.dataset.mode], `${charCount(raw)}/${LIMIT} chars`, score != null && `scored ${fmtScore(score)}`, i === state.finalIndex && "FINAL"];
      lines.push(`=== Draft ${i} (${bits.filter(Boolean).join(", ")}) ===`, raw, "");
    } else {
      const note = li.querySelector(".stopped-note") ? " (cut short)" : "";
      const score = li.dataset.score ? `, overall ${fmtScore(Number(li.dataset.score))}` : "";
      lines.push(`--- Critique ${i}${score}${note} ---`, raw);
      for (const c of li._caps ?? []) lines.push(`[capped at ${c.cap}: ${c.reason}${c.detail ? ` — ${c.detail}` : ""}]`);
      lines.push("");
    }
  }
  if (!$("summary").hidden) lines.push(`Outcome: ${$("summary").textContent.trim()}`);
  return lines.join("\n");
}

$("copy-trace").onclick = async () => {
  await navigator.clipboard.writeText(traceText());
  $("copy-trace").textContent = "Copied";
  setTimeout(() => ($("copy-trace").textContent = "Copy trace"), 1400);
};

/* ---------------- Run ---------------- */

function showError(msg) {
  $("error").textContent = msg;
  $("error").hidden = !msg;
}

function setRunning(running) {
  state.running = running;
  if (!running) state.finishing = false;
  renderButton();
  $("prompt").disabled = running;
  $("chats").classList.toggle("locked", running);
  $("picker-trigger").disabled = running || !state.models.length;
  document.querySelectorAll("#rounds button, #target button").forEach((b) => (b.disabled = running));
}

function renderButton() {
  const btn = $("generate");
  btn.classList.toggle("stop", state.running);
  btn.classList.toggle("finishing", state.finishing);
  $("generate-label").textContent = !state.running ? "Generate tweet" : state.finishing ? "Finishing… click to cancel" : "Finish now";
  $("generate-kbd").textContent = !state.running ? "⌘↵" : state.finishing ? "" : "esc";
}

// Graceful stop: the draft being written completes, a running critique is cut short.
// A second press cancels outright.
async function finishNow() {
  if (!state.running) return;
  if (state.finishing || !state.runId) return state.controller?.abort();
  state.finishing = true;
  renderButton();
  try {
    const res = await fetch(`/api/runs/${state.runId}/finish`, { method: "POST" });
    if (!res.ok) throw new Error();
  } catch {
    state.controller?.abort();
  }
}

function showSummary(ev) {
  const el = $("summary");
  const n = ev.final;
  const s = ev.score != null ? ` (<span class="mono">${fmtScore(ev.score)}</span>)` : "";
  const target = state.target === 10 ? "10/10" : `${state.target}+`;
  const text = {
    passed: `Draft <span class="mono">${n}</span> scored <span class="mono">${fmtScore(ev.score)}</span>, which clears the <span class="mono">${target}</span> bar. The loop stopped there.`,
    max_rounds: `Hit the <span class="mono">${state.maxRounds}</span>-round cap without clearing <span class="mono">${target}</span>. Using the best draft: draft <span class="mono">${n}</span>${s}.`,
    user: `You finished the loop early. Using draft <span class="mono">${n}</span>${s}, the latest complete draft.`,
  }[ev.reason];
  el.className = `summary ${ev.reason}`;
  el.innerHTML = `<span>${text}</span>`;
  el.hidden = false;
}

function handleEvent(ev) {
  switch (ev.type) {
    case "start": {
      addStep(ev.node, ev.index, ev.mode);
      $("progress").textContent = `round ${ev.index} of max ${state.maxRounds}`;
      if (ev.node === "generate") {
        $("result-label").textContent = `Writing draft ${ev.index}…`;
        setPreview("", { streaming: true });
      } else {
        $("result-label").textContent = `Critiquing draft ${ev.index}…`;
      }
      break;
    }
    case "token": {
      const li = stepEl(ev.node, ev.index);
      if (!li) break;
      const text = (li.dataset.raw || "") + ev.text;
      setStepText(li, ev.node, text);
      if (ev.node === "generate") setPreview(text.trimStart(), { streaming: true });
      break;
    }
    case "run":
      state.runId = ev.id;
      break;
    case "chat":
      if (state.chat?.id !== ev.id) {
        state.chat = { id: ev.id, title: ev.title, runs: [] };
        history.replaceState(null, "", `#chat=${ev.id}`);
        $("chat-title").textContent = ev.title;
      }
      state.runIndex = state.chat.runs.length;  // the run being written now
      renderPager(true);
      loadChats();
      break;
    case "done":
      finishStep(ev.node, ev.index, ev.content);
      if (ev.node === "reflect") finishCritique(ev.index, ev);
      if (ev.node === "generate") setPreview(ev.content);
      break;
    case "end": {
      const n = state.drafts.length;
      state.finalIndex = ev.final;
      $("progress").textContent = `done · ${n} draft${n === 1 ? "" : "s"}`;
      const final = stepEl("generate", ev.final);
      if (final) final.querySelector(".final-tag").hidden = false;
      showSummary(ev);
      $("copy-trace").disabled = false;
      break;
    }
    case "error":
      throw new Error(ev.message);
  }
}

async function generate() {
  const prompt = $("prompt").value.trim();
  if (!prompt || state.running) return $("prompt").focus();
  if (!state.model) return showError("No model selected. Is Ollama running?");

  resetView();
  setPreview("", { streaming: true });
  $("pipeline").hidden = true;
  setRunning(true);
  state.controller = new AbortController();

  try {
    const res = await fetch("/api/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: state.controller.signal,
      body: JSON.stringify({
        prompt,
        model: state.model,
        max_rounds: state.maxRounds,
        target_score: state.target,
        temperature: Number($("temperature").value),
        chat_id: state.chat?.id ?? null,
      }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      const detail = Array.isArray(data.detail) ? data.detail.map((d) => d.msg).join("; ") : data.detail;
      throw new Error(detail || `Request failed (${res.status})`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep;
      while ((sep = buffer.indexOf("\n\n")) !== -1) {
        const line = buffer.slice(0, sep).trim();
        buffer = buffer.slice(sep + 2);
        if (line.startsWith("data:")) handleEvent(JSON.parse(line.slice(5)));
      }
    }
  } catch (err) {
    if (err.name === "AbortError") $("progress").textContent = "cancelled";
    else showError(err.message);
  } finally {
    setRunning(false);
    document.querySelectorAll(".step.running").forEach((s) => {
      s.classList.remove("running");
      const live = s.querySelector(".live");
      if (live) live.textContent = "stopped";
    });
    $("copy-trace").disabled = !$("timeline").children.length;
    if (state.drafts.length) selectDraft(state.finalIndex ?? state.drafts.length);
    else {
      setPreview("");
      $("result-label").textContent = "Tweet";
      if (!$("timeline").children.length) $("pipeline").hidden = false;
    }
    syncChat();
  }
}

/* ---------------- Chats ---------------- */

function resetView() {
  stopEditing();
  showError("");
  state.drafts = [];
  state.scores = {};
  state.selected = null;
  state.finalIndex = null;
  state.runId = null;
  $("summary").hidden = true;
  $("copy-trace").disabled = true;
  $("timeline").innerHTML = "";
  $("result-source").hidden = true;
  $("result-label").textContent = "Tweet";
  $("progress").textContent = "";
  $("pipeline").hidden = false;
  setPreview("");
}

function timeAgo(seconds) {
  const d = Date.now() / 1000 - seconds;
  if (d < 60) return "just now";
  if (d < 3600) return `${Math.floor(d / 60)}m ago`;
  if (d < 86400) return `${Math.floor(d / 3600)}h ago`;
  if (d < 7 * 86400) return `${Math.floor(d / 86400)}d ago`;
  return new Date(seconds * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

async function api(path, options) {
  const res = await fetch(path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || `Request failed (${res.status})`);
  return data;
}

async function loadChats() {
  let chats = [];
  try { chats = (await api("/api/chats")).chats; } catch { return; }
  const list = $("chat-list");
  list.innerHTML = "";
  $("chats-empty").hidden = chats.length > 0;
  for (const c of chats) {
    const li = document.createElement("li");
    li.className = "chat-item" + (c.id === state.chat?.id ? " active" : "");
    li.title = c.preview || c.title;
    const score = c.score != null ? `<span class="${c.score >= state.target ? "pass" : ""}">${fmtScore(c.score)}</span>` : "";
    const runs = c.runs > 1 ? `<span>${c.runs} runs</span>` : "";
    li.innerHTML = `
      <span class="t">${escapeHtml(c.title)}</span>
      <span class="sub"><span>${timeAgo(c.updated_at)}</span>${runs}${score}</span>
      <button type="button" class="icon-btn del" aria-label="Delete chat" title="Delete chat">
        <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M3 4.5h10M6.5 4.5V3h3v1.5M5 4.5l.6 8.5h4.8l.6-8.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>`;
    li.onclick = () => openChat(c.id);
    li.querySelector(".del").onclick = (e) => { e.stopPropagation(); deleteChat(c); };
    list.append(li);
  }
}

function newChat() {
  if (state.running) return;
  state.chat = null;
  state.runIndex = 0;
  history.replaceState(null, "", location.pathname);
  resetView();
  $("chat-title").textContent = "New tweet";
  $("prompt").value = "";
  renderPager();
  loadChats();
  $("prompt").focus();
}

async function openChat(id) {
  if (state.running) return;
  try {
    state.chat = await api(`/api/chats/${id}`);
  } catch {
    return newChat();  // deleted or unknown: start fresh
  }
  history.replaceState(null, "", `#chat=${id}`);
  $("chat-title").textContent = state.chat.title;
  showRun(state.chat.runs.length - 1);
  loadChats();
}

async function deleteChat(chat) {
  if (state.running || !confirm(`Delete "${chat.title}"? This can't be undone.`)) return;
  await api(`/api/chats/${chat.id}`, { method: "DELETE" }).catch(() => {});
  if (state.chat?.id === chat.id) newChat();
  else loadChats();
}

// After a run, pull the saved chat so the pager and sidebar match what's stored.
async function syncChat() {
  if (!state.chat) return;
  try { state.chat = await api(`/api/chats/${state.chat.id}`); } catch { return; }
  state.runIndex = state.chat.runs.length - 1;
  renderPager();
  loadChats();
}

function renderPager(pending = false) {
  const runs = state.chat?.runs.length ?? 0;
  const total = runs + (pending ? 1 : 0);
  $("run-pager").hidden = total < 1;
  $("run-label").textContent = total ? `run ${state.runIndex + 1} of ${total}` : "";
  $("run-prev").disabled = pending || state.runIndex <= 0;
  $("run-next").disabled = pending || state.runIndex >= runs - 1;
}

// Rebuild a saved run on screen by replaying its stored steps through the live event handler.
function showRun(i) {
  const run = state.chat?.runs[i];
  resetView();
  state.runIndex = Math.max(0, i);
  renderPager();
  if (!run) return;

  const s = run.settings;
  $("prompt").value = run.prompt;
  state.target = s.target_score;
  state.maxRounds = s.max_rounds;
  $("temperature").value = s.temperature;
  if (state.models.some((m) => m.name === s.model)) picker.setValue(s.model);
  renderLoopControls();
  renderTemperature();

  state.replaying = true;
  try {
    for (const step of run.steps) {
      handleEvent({ type: "start", node: step.node, index: step.index, mode: step.mode });
      handleEvent({ type: "done", ...step });
    }
    if (run.outcome) handleEvent({ type: "end", ...run.outcome });
    else if (run.steps.length) $("progress").textContent = run.status === "error" ? "failed" : "stopped";
  } finally {
    state.replaying = false;
  }
  $("copy-trace").disabled = !run.steps.length;
  if (state.drafts.length) selectDraft(state.finalIndex ?? state.drafts.length);
  else { setPreview(""); $("result-label").textContent = "Tweet"; $("pipeline").hidden = run.steps.length > 0; }
  document.querySelector(".workspace").scrollTop = 0;
}

$("new-chat").onclick = newChat;
$("run-prev").onclick = () => showRun(state.runIndex - 1);
$("run-next").onclick = () => showRun(state.runIndex + 1);
$("toggle-chats").onclick = () => {
  if (window.innerWidth > 1180) {
    document.body.classList.toggle("chats-hidden");
    localStorage.setItem("chatsHidden", document.body.classList.contains("chats-hidden") ? "1" : "");
  } else {
    document.body.classList.toggle("chats-shown");
  }
};
if (localStorage.getItem("chatsHidden")) document.body.classList.add("chats-hidden");

$("generate").onclick = () => (state.running ? finishNow() : generate());
document.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); generate(); }
  else if (e.key === "Escape" && state.running && !picker.open) finishNow();
});

async function init() {
  initExamples();
  initLoopControls();
  initTemperature();
  picker.init();
  await loadModels();
  const id = new URLSearchParams(location.hash.slice(1)).get("chat");
  if (id) await openChat(id);
  else loadChats();
}

init();
