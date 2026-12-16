const $ = (id) => document.getElementById(id);
const LIMIT = 280;
const RING = 2 * Math.PI * 9;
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
  outcome: null,       // the run's end event: { reason, final, score }
  failed: false,       // the run ended in an error
  aborted: false,      // the run was force-stopped
  runId: null,
  controller: null,
  running: false,
  finishing: false,
  chat: null,          // { id, title, runs } of the open chat, null for a new one
  runIndex: 0,         // which of the chat's runs is on screen
  replaying: false,    // rebuilding a saved run (no animation, no live effects)
};

const fmtScore = (n) => `${Number(n).toFixed(1)}/10`;
const pad = (n) => String(n).padStart(2, "0");
const charCount = (text) => [...text].length;
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const targetLabel = () => (state.target === 10 ? "10/10" : `${state.target}+`);
const narrow = () => window.matchMedia("(max-width: 1100px)").matches;

/* ═════════════════ Living pixel matrix (background) ═════════════════
   A low-res pixel skyline rendered to a tiny canvas and scaled up with crisp pixels.
   Idle: windows slowly twinkle. Drafting: mint windows shimmer. Critiquing: crimson
   windows pulse and a scan line sweeps. Validated: a mint wave crosses once and settles. */
const matrix = (() => {
  const canvas = $("matrix");
  const ctx = canvas.getContext("2d");
  const CELL = 6;
  const MINT = [110, 242, 165];
  const RED = [255, 46, 59];
  const TEAL = [64, 150, 140];
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let cols = 0, rows = 0, img = null, base = null, windows = [];
  let mode = "idle", sweepStart = 0, last = 0;
  const sparks = new Map();
  const t0 = performance.now();

  // Seeded PRNG so the skyline keeps its shape across resizes.
  function rng(seed) {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function build() {
    cols = Math.ceil(window.innerWidth / CELL);
    rows = Math.ceil(window.innerHeight / CELL);
    canvas.width = cols;
    canvas.height = rows;
    canvas.style.width = `${cols * CELL}px`;
    canvas.style.height = `${rows * CELL}px`;
    img = ctx.createImageData(cols, rows);
    base = new Uint8ClampedArray(cols * rows * 4);
    windows = [];
    sparks.clear();
    const rand = rng(1337);

    // Sky: near-black with faint per-column variance (reads as vertical slats).
    for (let x = 0; x < cols; x++) {
      const tone = rand() * 0.6;
      for (let y = 0; y < rows; y++) {
        const i = (y * cols + x) * 4;
        const v = tone * 0.5 + rand() * 0.22;
        base[i] = 7 + v * 6; base[i + 1] = 14 + v * 14; base[i + 2] = 17 + v * 14; base[i + 3] = 255;
      }
    }
    // Skyline: blocks of varying width and height rising from the bottom, with window grids.
    let x = 0;
    while (x < cols) {
      const w = 3 + Math.floor(rand() * 9);
      const h = Math.floor(rows * (0.16 + rand() * 0.52));
      const tone = 0.3 + rand() * 0.7;
      const top = rows - h;
      for (let bx = x; bx < Math.min(cols, x + w); bx++) {
        for (let y = top; y < rows; y++) {
          const i = (y * cols + bx) * 4;
          const v = tone * (0.5 + rand() * 0.22);
          base[i] = 9 + v * 15; base[i + 1] = 24 + v * 40; base[i + 2] = 27 + v * 38;
          const isWindow = (bx - x) % 2 === 1 && (y - top) % 3 !== 0 && bx < x + w - 1;
          if (isWindow && rand() < 0.5) {
            const lit = rand();
            base[i] = 16 + lit * 30; base[i + 1] = 46 + lit * 74; base[i + 2] = 48 + lit * 62;
            windows.push(y * cols + bx);
          }
        }
      }
      x += w + (rand() < 0.3 ? 1 : 0);
    }
    paint(performance.now(), true);
  }

  function blend(d, idx, color, k) {
    const i = idx * 4;
    d[i] += (color[0] - d[i]) * k;
    d[i + 1] += (color[1] - d[i + 1]) * k;
    d[i + 2] += (color[2] - d[i + 2]) * k;
  }

  function spawn(rate, color, minLife, maxLife, amp = 1) {
    if (!windows.length) return;
    let n = Math.floor(rate) + (Math.random() < rate % 1 ? 1 : 0);
    while (n-- > 0) {
      const idx = windows[(Math.random() * windows.length) | 0];
      sparks.set(idx, { life: 0, max: minLife + Math.random() * (maxLife - minLife), color, amp: amp * (0.75 + Math.random() * 0.25) });
    }
  }

  function paint(now, still = false) {
    if (!img) return;
    const d = img.data;
    d.set(base);
    if (!still) {
      if (mode === "draft") spawn(5, MINT, 14, 36);
      else if (mode === "critique") spawn(2.2, RED, 20, 44);
      else spawn(0.35, TEAL, 30, 80, 0.7);
    }
    for (const [idx, s] of sparks) {
      if (!still) s.life += 1;
      if (s.life >= s.max) { sparks.delete(idx); continue; }
      blend(d, idx, s.color, Math.sin((Math.PI * s.life) / s.max) * s.amp);
    }
    const t = (now - t0) / 1000;
    if (mode === "critique" && !still) {
      // Crimson scan line climbing the skyline.
      const y = rows - ((t * rows * 0.32) % rows);
      for (let dy = -2; dy <= 2; dy++) {
        const row = Math.round(y) + dy;
        if (row < 0 || row >= rows) continue;
        const k = (1 - Math.abs(dy) / 3) * 0.32;
        for (let cx = 0; cx < cols; cx++) blend(d, row * cols + cx, RED, k);
      }
    }
    if (sweepStart) {
      const p = (now - sweepStart) / 1700;
      if (p >= 1) sweepStart = 0;
      else {
        const front = p * (cols + 60) - 30;
        const from = Math.max(0, Math.floor(front - 22));
        const to = Math.min(cols - 1, Math.ceil(front + 22));
        for (let cx = from; cx <= to; cx++) {
          const k = (1 - Math.abs(cx - front) / 22) * 0.75;
          if (k <= 0) continue;
          for (let y = 0; y < rows; y++) {
            const i = (y * cols + cx) * 4;
            const lum = (base[i + 1] - 14) / 110;
            blend(d, y * cols + cx, MINT, k * (0.25 + Math.max(0, lum)));
          }
        }
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  function loop(now) {
    requestAnimationFrame(loop);
    if (document.hidden) return;
    const fps = mode !== "idle" || sweepStart ? 24 : 6;
    if (now - last < 1000 / fps) return;
    last = now;
    paint(now);
  }

  let resizeTimer = 0;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(build, 160);
  });
  build();
  if (!reduce) requestAnimationFrame(loop);

  return {
    setMode(next) { mode = next; },
    sweep() {
      if (reduce) return;
      sweepStart = performance.now();
      spawn(70, MINT, 30, 90, 0.9); // after-glow that settles
    },
  };
})();

function setAgentMode(mode) {
  document.body.dataset.agent = mode;
  matrix.setMode(mode);
  const cs = $("console-state");
  cs.className = `console-state${mode === "draft" ? " live" : mode === "critique" ? " live critique" : ""}`;
  cs.querySelector("span").textContent = mode === "draft" ? "DRAFTING" : mode === "critique" ? "VALIDATING" : state.running ? "LIVE" : "IDLE";
}

/* ═════════════════ Console log ═════════════════ */
const K = {
  com: (s) => `<span class="k-com">${escapeHtml(s)}</span>`,
  fn: (s) => `<span class="k-fn">${escapeHtml(s)}</span>`,
  kw: (s) => `<span class="k-kw">${escapeHtml(s)}</span>`,
  key: (s) => `<span class="k-key">${escapeHtml(s)}</span>`,
  str: (s) => `<span class="k-str">"${escapeHtml(s)}"</span>`,
  num: (n) => `<span class="k-num">${escapeHtml(n)}</span>`,
  p: (s) => `<span class="k-p">${escapeHtml(s)}</span>`,
};

const log = {
  n: 0,
  streamLi: null,
  tok: 0,
  get el() { return $("log"); },

  reset(mode = "run") {
    this.el.innerHTML = "";
    this.el.classList.toggle("standby", mode === "standby");
    this.mode = mode;
    this.n = 0;
    this.streamLi = null;
  },

  line(code = "", cls = "") {
    const el = this.el;
    const stick = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
    const li = document.createElement("li");
    li.className = cls;
    li.innerHTML = `<span class="ln">${String(++this.n).padStart(4, "0")}</span><span class="code">${code}</span>`;
    el.querySelector(".cursor")?.classList.remove("cursor");
    li.classList.add("cursor");
    el.append(li);
    if (stick) el.scrollTop = el.scrollHeight;
    return li;
  },

  blank() { this.line(""); },

  // Idle screen: the agent loop itself, as pseudo-code that tracks the current settings.
  standby() {
    this.reset("standby");
    const cmp = state.target === 10 ? "==" : ">=";
    this.line(K.com("// REFLECTION_AGENT"), "mint");
    this.line(`${K.fn("hello")}${K.p("(")}${K.key("you")}${K.p(") {")}`);
    this.line(`  ${K.kw("await")} ${K.key("prompt")}${K.p(";")}`);
    this.line(K.p("}"));
    this.blank();
    this.line(K.com("// VALIDATING"), "red");
    this.line(`${K.fn("validate")}${K.p("(")}${K.key("draft")}${K.p(") {")}`, "red");
    this.line(`  ${K.kw("while")} ${K.p("(")}${K.key("round")} ${K.p("<=")} ${K.num(state.maxRounds)}${K.p(") {")}`, "red");
    this.line(`    ${K.key("score")} ${K.p("=")} ${K.fn("critique")}${K.p("(")}${K.key("draft")}${K.p(");")}`, "red");
    this.line(`    ${K.kw("if")} ${K.p("(")}${K.key("score")} ${K.p(cmp)} ${K.num(state.target)}${K.p(") {")}`, "red");
    this.line(`      ${K.kw("return")} ${K.key("draft")}${K.p(";")}`, "mint");
    this.line(`    ${K.p("}")}`, "red");
    this.line(`    ${K.key("draft")} ${K.p("=")} ${K.fn("revise")}${K.p("(")}${K.key("draft")}${K.p(");")}`, "red");
    this.line(`  ${K.p("}")}`, "red");
    this.line(`  ${K.kw("return")} ${K.fn("best")}${K.p("(")}${K.key("drafts")}${K.p(");")}`);
    this.line(K.p("}"));
  },

  init(s, prompt, restoredAt, runLabel) {
    const when = restoredAt ? new Date(restoredAt * 1000) : new Date();
    const time = when.toLocaleTimeString([], { hour12: false });
    this.line(K.com(`// ${restoredAt ? `RESTORED${runLabel ? ` · ${runLabel}` : ""}` : "SESSION_INIT"} · ${time}`), "mint");
    this.line(`${K.fn("init_agent")}${K.p("(")}${K.str(s.model)}${K.p(");")}`);
    this.line(`${K.key("target_score")} ${K.p("=")} ${K.num(Number(s.target_score).toFixed(1))}${K.p(";")}`);
    this.line(`${K.key("max_rounds")} ${K.p("=")} ${K.num(s.max_rounds)}${K.p(";")}`);
    this.line(`${K.key("temperature")} ${K.p("=")} ${K.num(Number(s.temperature).toFixed(1))}${K.p(";")}`);
    this.line(`${K.key("prompt")} ${K.p("=")} ${K.str(clip(prompt.replace(/\s+/g, " "), 64))}${K.p(";")}`);
  },

  draftStart(i, mode) {
    this.blank();
    const tag = mode === "new_angle" ? " · new angle" : mode === "refine" ? " · refine" : "";
    this.line(K.com(`// DRAFT_${pad(i)}${tag}`), "mint");
    const src = i === 1 ? "prompt" : `critique_${pad(i - 1)}`;
    this.line(`${K.fn(mode === "new_angle" ? "explore" : "generate")}${K.p("(")}${K.key(src)}${K.p(") {")}`);
    this.tok = 0;
    this.streamLi = state.replaying ? null : this.line(this.streamCode());
  },

  critiqueStart(i) {
    this.blank();
    this.line(K.com(`// VALIDATING draft_${pad(i)}`), "red");
    this.line(`${K.fn("critique")}${K.p("(")}${K.key(`draft_${pad(i)}`)}${K.p(") {")}`, "red");
    this.tok = 0;
    this.streamLi = state.replaying ? null : this.line(this.streamCode(), "red");
  },

  streamCode() { return `  ${K.key("stream")}${K.p(":")} ${K.num(this.tok)} ${K.key("tok")}`; },

  tick() {
    if (!this.streamLi) return;
    this.tok += 1;
    this.streamLi.querySelector(".code").innerHTML = this.streamCode();
  },

  draftDone(i, content) {
    this.streamLi = null;
    const n = charCount(content);
    const over = n > LIMIT;
    this.line(`  ${K.key("chars")}${K.p(":")} ${K.num(n)}${K.p("/")}${K.num(LIMIT)}${K.p(";")}`, over ? "red" : "");
    this.line(`  ${K.key("status")}${K.p(":")} ${K.str(over ? "over_limit" : "submitted")}${K.p(";")}`);
    this.line(K.p("}"));
  },

  critiqueDone(i, ev) {
    this.streamLi = null;
    if (ev.stopped) {
      this.line(`  ${K.key("status")}${K.p(":")} ${K.str("cut_short")}${K.p(";")}`, "red");
      this.line(K.p("}"), "red");
      return;
    }
    if (ev.repeat_of) this.line(`  ${K.fn("repeat_of")}${K.p("(")}${K.key(`draft_${pad(ev.repeat_of)}`)}${K.p(");")}  ${K.com("// grade carried")}`, "red");
    const dims = Object.entries(ev.rubric || {});
    for (let k = 0; k < dims.length; k += 2) {
      const pair = dims.slice(k, k + 2).map(([name, d]) => `${K.key(name.toLowerCase())}${K.p(":")} ${K.num(d.score)}`);
      this.line(`  ${pair.join(K.p(", "))}${K.p(k + 2 >= dims.length ? ";" : ",")}`, "red");
    }
    for (const c of ev.caps || []) {
      const name = c.reason.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
      this.line(`  ${K.fn("cap")}${K.p("(")}${K.str(name)}${K.p(", ")}${K.num(c.cap)}${K.p(");")}`, "red");
    }
    const pass = ev.score != null && ev.score >= state.target;
    const score = ev.score != null ? K.num(Number(ev.score).toFixed(1)) : K.str("n/a");
    this.line(`  ${K.key("score")} ${K.p("=")} ${score}${K.p(";")}`, pass ? "mint" : "red");
    this.line(`  ${K.key("flag")}${K.p(":")} ${K.str(pass ? "passed" : "below_threshold")}${K.p(";")}`, pass ? "mint" : "red");
    this.line(K.p("}"), "red");
    if (!pass && ev.next_mode) this.line(`${K.key("next")} ${K.p("=")} ${K.str(ev.next_mode)}${K.p(";")}`);
  },

  end(ev) {
    this.blank();
    const score = ev.score != null ? `  ${K.com(`// ${fmtScore(ev.score)}`)}` : "";
    const ret = (expr) => `${K.kw("return")} ${expr}${K.p(";")}${score}`;
    if (ev.reason === "passed") {
      this.line(K.com("// VALIDATED"), "mint");
      this.line(ret(K.key(`draft_${pad(ev.final)}`)), "mint");
    } else if (ev.reason === "max_rounds") {
      this.line(K.com("// ROUND_CAP reached"), "red");
      this.line(ret(`${K.fn("best")}${K.p("(")}${K.key(`draft_${pad(ev.final)}`)}${K.p(")")}`));
    } else {
      this.line(K.com("// HALTED by operator"), "red");
      this.line(ret(K.key(`draft_${pad(ev.final)}`)));
    }
  },

  note(text, cls = "red") { this.line(K.com(text), cls); },
  error(msg) { this.line(`${K.fn("error")}${K.p("(")}${K.str(clip(msg, 90))}${K.p(");")}`, "red"); },
};

/* ═════════════════ Status badge ═════════════════ */
function setBadge(kind, text) {
  const el = $("status-badge");
  el.className = `badge b-${kind}`;
  el.textContent = text;
}

function renderOutcomeBadge() {
  const o = state.outcome;
  const n = state.drafts.length;
  if (o) {
    const s = o.score != null ? fmtScore(o.score) : null;
    if (o.reason === "passed") return setBadge("pass", `Score ${s} · validated`);
    if (o.reason === "max_rounds") return setBadge("cap", `Round cap · best draft${s ? ` ${s}` : ""}`);
    return setBadge("halt", `Halted · draft_${pad(o.final)}${s ? ` · ${s}` : ""}`);
  }
  if (!n) return setBadge(state.failed ? "error" : state.aborted ? "halt" : "idle", state.failed ? "Error" : state.aborted ? "Aborted" : "Standby // awaiting payload");
  setBadge(state.failed ? "error" : "halt", `${state.failed ? "Error" : "Halted"} · showing draft_${pad(state.selected ?? n)}`);
}

/* ═════════════════ Composer controls ═════════════════ */
function initExamples() {
  for (const [label, text] of EXAMPLES) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip";
    b.textContent = label;
    b.onclick = () => {
      $("prompt").value = text;
      onPromptInput();
      $("prompt").focus();
    };
    $("examples").append(b);
  }
}

function onPromptInput() {
  const p = $("prompt");
  $("prompt-count").textContent = `${charCount(p.value)} / 4000`;
  // Grow with the text instead of showing a resize grip.
  p.style.height = "auto";
  p.style.height = `${Math.min(p.scrollHeight, 320)}px`;
  renderButton();
}

function initSegmented(id, key) {
  $(id).addEventListener("click", (e) => {
    const v = e.target.closest("button")?.dataset.v;
    if (v === undefined || state.running) return;
    state[key] = Number(v);
    localStorage.setItem(key, v);
    renderLoopControls();
  });
}

function renderLoopControls() {
  for (const b of $("target").children) b.setAttribute("aria-checked", String(Number(b.dataset.v) === state.target));
  for (const b of $("rounds").children) b.setAttribute("aria-checked", String(Number(b.dataset.v) === state.maxRounds));
  const t = targetLabel();
  $("loop-hint").innerHTML = `Stops at <b>${t}${state.target === 10 ? "" : "/10"}</b> or after <b>${state.maxRounds}</b> rounds.`;
  $("schematic-loop").textContent = `LOOP UNTIL SCORE ${state.target === 10 ? "= 10" : `≥ ${state.target}`} · MAX ${state.maxRounds} ROUNDS`;
  if (log.mode === "standby") log.standby();
}

function renderTemperature() {
  const t = $("temperature");
  $("temp-val").textContent = Number(t.value).toFixed(1);
  t.style.setProperty("--p", `${(t.value / t.max) * 100}%`);
}

function initControls() {
  initExamples();
  initSegmented("target", "target");
  initSegmented("rounds", "maxRounds");
  renderLoopControls();
  const t = $("temperature");
  t.value = localStorage.getItem("temperature") ?? "0.7";
  t.oninput = () => { localStorage.setItem("temperature", t.value); renderTemperature(); };
  renderTemperature();
  $("prompt").addEventListener("input", onPromptInput);
  onPromptInput();
}

/* ═════════════════ Model picker ═════════════════ */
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
      li.setAttribute("aria-selected", String(m.name === state.model));
      li.innerHTML = `
        <svg class="check" viewBox="0 0 16 16" width="12" height="12"><path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="square"/></svg>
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
      else if (e.key === "Escape" || e.key === "Tab") { e.stopPropagation(); this.toggle(false); $("picker-trigger").focus(); }
    });
    document.addEventListener("mousedown", (e) => {
      if (this.open && !$("picker").contains(e.target)) this.toggle(false);
    });
  },
};

async function loadModels() {
  const status = $("ollama-status");
  const setStatus = (cls, text) => { status.className = `link-status ${cls}`; status.querySelector("span").textContent = text; };
  try {
    const res = await fetch("/api/models");
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || res.statusText);
    if (!data.models.length) throw new Error("No models installed. Run `ollama pull <model>` and reload.");
    state.models = data.models;
    const saved = localStorage.getItem("model");
    picker.setValue(data.models.some((m) => m.name === saved) ? saved : data.default);
    $("picker-trigger").disabled = false;
    setStatus("ok", `OLLAMA // ${data.models.length} MODEL${data.models.length > 1 ? "S" : ""}`);
  } catch (err) {
    $("picker-value").textContent = "no models";
    setStatus("bad", "OLLAMA // OFFLINE");
    showError(err.message);
  }
}

/* ═════════════════ Tweet preview ═════════════════ */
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
  const post = $("post");
  post.classList.toggle("disabled", !ready);
  post.setAttribute("aria-disabled", String(!ready));
  post.tabIndex = ready ? 0 : -1;
  if (ready) post.href = `https://x.com/intent/post?text=${encodeURIComponent(text)}`;
  else post.removeAttribute("href");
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
  setPreview(state.drafts[index - 1]);
  const score = state.scores[index];
  if (index === state.finalIndex || (state.finalIndex == null && index === state.drafts.length)) renderOutcomeBadge();
  else setBadge("select", `draft_${pad(index)} selected${score != null ? ` · ${fmtScore(score)}` : ""}`);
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
  setBadge("select", `Edited · draft_${pad(state.selected ?? state.drafts.length)}`);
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

/* ═════════════════ Reflection trace ═════════════════ */
const DIM_RE = /^[\s*\-•#]*\**\s*(hook|specificity|logic|voice)\s*\**\s*:?\s*\**\s*(\d+(?:\.\d+)?)\s*\/\s*10\s*\**\s*[—–\-:]*\s*(.*)$/i;
const FLAG_RE = /^[\s*\-•#]*\**\s*(vague filler|logic slip)\s*\**\s*:?\s*\**\s*(yes|no)\b\s*\**\s*[—–\-:]*\s*(.*)$/i;

// Critiques arrive as a rubric (one line per dimension, two yes/no flags) followed by
// light-markdown fixes. The rubric renders as a scorecard; `caps` are the caps the server
// actually applied (while streaming, raised flags are shown instead).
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
        <span class="r-name">${escapeHtml(d.name)}</span>
        <span class="r-score ${tone(d.score)}">${d.score}</span>
        <span class="r-why">${inline(d.reason)}</span>`).join("")}</div>`
    : "";
  const shown = caps ?? flags.map((f) => ({ cap: null, reason: f.reason, detail: f.detail }));
  const capHtml = shown.length
    ? `<div class="caps">${shown.map((c) => `<span class="cap"><b>■ ${c.cap != null ? `Capped ${Number(c.cap).toFixed(1)} · ` : ""}${escapeHtml(c.reason)}</b>${c.detail ? `<span>${escapeHtml(c.detail)}</span>` : ""}</span>`).join("")}</div>`
    : "";
  const fixes = out.length ? `${dims.length ? '<div class="fixes-label">FIXES</div>' : ""}${out.join("")}` : "";
  return card + capHtml + fixes;
}

function addStep(node, index, mode) {
  $("pipeline").hidden = true;
  document.querySelectorAll(".step.running").forEach((s) => s.classList.remove("running"));

  const kind = node === "generate" ? "draft" : "critique";
  const li = document.createElement("li");
  li.className = `step ${kind} running`;
  li.dataset.index = index;
  if (mode) li.dataset.mode = mode;
  const modeTag = kind === "draft" && mode && mode !== "first"
    ? `<span class="h-mode ${mode}">${mode === "new_angle" ? "New angle" : "Refine"}</span>` : "";
  li.innerHTML = kind === "draft"
    ? `<div class="marker"><i></i></div>
       <div class="card">
         <div class="card-head">
           <span class="h-id">Draft_${pad(index)}</span><span class="h-sep">·</span><span class="h-chars">0/${LIMIT} chars</span>
           ${modeTag}
           <span class="chip-score" hidden></span>
           <span class="delta" hidden></span>
           <span class="tag-final" hidden>Final</span>
           <span class="spacer"></span>
           <span class="h-live">Writing</span>
           <button type="button" class="use" hidden>Use this draft</button>
         </div>
         <div class="card-body"></div>
       </div>`
    : `<div class="marker"><i></i></div>
       <div class="card">
         <div class="card-head">
           <span class="tag-red">Critique_${pad(index)}</span>
           <span class="chip-score tag" hidden></span>
           <span class="h-note" hidden></span>
           <span class="spacer"></span>
           <span class="h-live red">Reviewing</span>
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
  li.dataset.raw = text;
  if (node === "generate") {
    body.textContent = text.trimStart();
    const n = charCount(text.trim());
    const chars = li.querySelector(".h-chars");
    chars.textContent = `${n}/${LIMIT} chars`;
    chars.classList.toggle("over", n > LIMIT);
  } else {
    body.innerHTML = renderCritique(text, li._caps);
  }
}

function finishStep(node, index, content) {
  const li = stepEl(node, index) || addStep(node, index);
  li.classList.remove("running");
  li.classList.add("done");
  li.querySelector(".h-live")?.remove();
  setStepText(li, node, content);
  if (node === "generate") {
    li.querySelector(".use").hidden = false;
    state.drafts[index - 1] = content;
  }
}

function showScore(chip, score, prefix = "") {
  if (!chip || score == null) return;
  chip.textContent = `${prefix}${fmtScore(score)}`;
  chip.classList.toggle("pass", score >= state.target);
  chip.classList.toggle("fail", score < state.target);
  chip.hidden = false;
}

function finishCritique(index, ev) {
  const li = stepEl("reflect", index);
  if (!li) return;
  const note = li.querySelector(".h-note");
  if (ev.stopped) {
    li.dataset.stopped = "1";
    note.textContent = "Cut short";
    note.classList.add("warn");
    note.hidden = false;
    return;
  }
  state.scores[index] = ev.score;
  li.dataset.score = ev.score ?? "";
  li._caps = ev.caps ?? [];
  setStepText(li, "reflect", li.dataset.raw || "");
  showScore(li.querySelector(".chip-score"), ev.score, "Score ");
  const draft = stepEl("generate", index);
  showScore(draft?.querySelector(".chip-score"), ev.score);
  if (ev.repeat_of) {
    note.textContent = `Repeat of draft_${pad(ev.repeat_of)}`;
    note.hidden = false;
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
    `Model: ${state.model} · stop at ${targetLabel()}${state.target === 10 ? "" : "/10"} · max ${state.maxRounds} rounds · creativity ${Number($("temperature").value).toFixed(1)}`,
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
      const note = li.dataset.stopped ? " (cut short)" : "";
      const score = li.dataset.score ? `, overall ${fmtScore(Number(li.dataset.score))}` : "";
      lines.push(`--- Critique ${i}${score}${note} ---`, raw);
      for (const c of li._caps ?? []) lines.push(`[capped at ${c.cap}: ${c.reason}${c.detail ? ` — ${c.detail}` : ""}]`);
      lines.push("");
    }
  }
  if (!$("summary").hidden) lines.push(`Outcome: ${$("summary").querySelector(".summary-text")?.textContent.trim() ?? ""}`);
  return lines.join("\n");
}

$("copy-trace").onclick = async () => {
  await navigator.clipboard.writeText(traceText());
  $("copy-trace").textContent = "Copied";
  setTimeout(() => ($("copy-trace").textContent = "Copy trace"), 1400);
};

/* ═════════════════ Run ═════════════════ */
function showError(msg) {
  $("error").textContent = msg;
  $("error").hidden = !msg;
}

function setRunning(running) {
  state.running = running;
  if (!running) state.finishing = false;
  renderButton();
  for (const el of [$("prompt"), $("temperature"), $("new-chat")]) el.disabled = running;
  document.querySelectorAll("#rounds button, #target button, #examples button").forEach((b) => (b.disabled = running));
  $("picker-trigger").disabled = running || !state.models.length;
  $("rail").classList.toggle("locked", running);
  $("log").classList.toggle("live", running);
  renderPager(running);
}

function renderButton() {
  const btn = $("generate");
  btn.classList.toggle("abort", state.running);
  btn.classList.toggle("finishing", state.finishing);
  $("generate-label").textContent = !state.running ? "Generate tweet" : state.finishing ? "Finishing… click to force stop" : "Abort run";
  $("generate-kbd").textContent = !state.running ? "⌘↵" : state.finishing ? "" : "esc";
  btn.disabled = !state.running && !$("prompt").value.trim();
  btn.title = !state.running ? "" : state.finishing ? "Stop immediately" : "Stop after the current step and keep the best draft";
}

// Graceful stop: the draft being written completes, a running critique is cut short.
// A second press cancels outright.
async function finishNow() {
  if (!state.running) return;
  if (state.finishing || !state.runId) return state.controller?.abort();
  state.finishing = true;
  renderButton();
  log.note("// ABORT_REQUESTED → finishing current step");
  try {
    const res = await fetch(`/api/runs/${state.runId}/finish`, { method: "POST" });
    if (!res.ok) throw new Error();
  } catch {
    state.controller?.abort();
  }
}

function showSummary(ev) {
  const el = $("summary");
  const n = pad(ev.final);
  const s = ev.score != null ? fmtScore(ev.score) : null;
  const t = targetLabel();
  const [kind, label, text] = {
    passed: ["pass", "Validated", `draft_<b>${n}</b> scored <b>${s}</b> and cleared the <b>${t}</b> bar.`],
    max_rounds: ["cap", "Round cap", `<b>${state.maxRounds}</b> rounds without clearing <b>${t}</b>. Best draft: draft_<b>${n}</b>${s ? ` at <b>${s}</b>` : ""}.`],
    user: ["halt", "Halted", `Stopped early. Using draft_<b>${n}</b>${s ? ` (<b>${s}</b>)` : ""}, the latest complete draft.`],
  }[ev.reason];
  el.innerHTML = `<span class="badge b-${kind}">${label}</span><span class="summary-text">${text}</span>`;
  el.hidden = false;
}

function flashValidated() {
  const card = $("payload");
  card.classList.remove("validated");
  void card.offsetWidth; // restart the animation
  card.classList.add("validated");
}

function handleEvent(ev) {
  switch (ev.type) {
    case "run":
      state.runId = ev.id;
      break;
    case "chat":
      if (state.chat?.id !== ev.id) {
        state.chat = { id: ev.id, title: ev.title, runs: [] };
        history.replaceState(null, "", `#chat=${ev.id}`);
      }
      state.runIndex = state.chat.runs.length; // the run being written now
      renderSessionHead(1);
      renderPager(true);
      loadChats();
      break;
    case "start": {
      addStep(ev.node, ev.index, ev.mode);
      $("progress").textContent = `Round ${pad(ev.index)}/${pad(state.maxRounds)}`;
      const round = `${ev.index}/${state.maxRounds}`;
      if (ev.node === "generate") {
        log.draftStart(ev.index, ev.mode);
        if (!state.replaying) {
          setBadge("draft", `Drafting ${round}`);
          setPreview("", { streaming: true });
          $("payload").classList.remove("scanning");
          setAgentMode("draft");
        }
      } else {
        log.critiqueStart(ev.index);
        if (!state.replaying) {
          setBadge("critique", `Critiquing ${round}`);
          $("payload").classList.add("scanning");
          setAgentMode("critique");
        }
      }
      break;
    }
    case "token": {
      const li = stepEl(ev.node, ev.index);
      if (!li) break;
      const text = (li.dataset.raw || "") + ev.text;
      setStepText(li, ev.node, text);
      if (ev.node === "generate") setPreview(text.trimStart(), { streaming: true });
      log.tick();
      break;
    }
    case "done":
      finishStep(ev.node, ev.index, ev.content);
      if (ev.node === "reflect") {
        finishCritique(ev.index, ev);
        log.critiqueDone(ev.index, ev);
      } else {
        log.draftDone(ev.index, ev.content);
        if (!state.replaying) setPreview(ev.content);
      }
      break;
    case "end": {
      state.finalIndex = ev.final;
      state.outcome = ev;
      const n = state.drafts.length;
      $("progress").textContent = `Done · ${pad(n)} draft${n === 1 ? "" : "s"}`;
      stepEl("generate", ev.final)?.querySelector(".tag-final")?.removeAttribute("hidden");
      showSummary(ev);
      $("copy-trace").disabled = false;
      log.end(ev);
      if (!state.replaying) {
        $("payload").classList.remove("scanning");
        setAgentMode("idle");
        if (ev.reason === "passed") { matrix.sweep(); flashValidated(); }
      }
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
  $("pipeline").hidden = true;
  setPreview("", { streaming: true });
  state.runIndex = state.chat?.runs.length ?? 0; // the run about to be written
  setRunning(true);
  setBadge("draft", `Drafting 1/${state.maxRounds}`);
  const settings = { model: state.model, target_score: state.target, max_rounds: state.maxRounds, temperature: Number($("temperature").value) };
  log.reset();
  log.init(settings, prompt);
  setAgentMode("draft");
  state.controller = new AbortController();

  try {
    const res = await fetch("/api/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: state.controller.signal,
      body: JSON.stringify({ prompt, ...settings, chat_id: state.chat?.id ?? null }),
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
    if (err.name === "AbortError") {
      state.aborted = true;
      $("progress").textContent = "Aborted";
      log.note("// ABORTED · stream closed");
    } else {
      state.failed = true;
      showError(err.message);
      log.error(err.message);
    }
  } finally {
    setRunning(false);
    setAgentMode("idle");
    $("payload").classList.remove("scanning");
    document.querySelectorAll(".step.running").forEach((s) => {
      s.classList.remove("running");
      const live = s.querySelector(".h-live");
      if (live) live.textContent = "Stopped";
    });
    $("copy-trace").disabled = !$("timeline").children.length;
    if (state.drafts.length) selectDraft(state.finalIndex ?? state.drafts.length);
    else {
      setPreview("");
      if (!$("timeline").children.length) $("pipeline").hidden = false;
      renderOutcomeBadge();
    }
    syncChat();
  }
}

/* ═════════════════ Chats (recent runs) ═════════════════ */
function resetView() {
  stopEditing();
  showError("");
  Object.assign(state, { drafts: [], scores: {}, selected: null, finalIndex: null, outcome: null, failed: false, aborted: false, runId: null });
  $("summary").hidden = true;
  $("summary").innerHTML = "";
  $("copy-trace").disabled = true;
  $("timeline").innerHTML = "";
  $("progress").textContent = "";
  $("pipeline").hidden = false;
  $("payload").classList.remove("scanning", "validated");
  setBadge("idle", "Standby // awaiting payload");
  setPreview("");
}

function renderSessionHead(pendingRuns = 0) {
  const c = state.chat;
  $("chat-title").textContent = c ? c.title : "New tweet.";
  const runs = c ? c.runs.length + pendingRuns : 0;
  $("session-kicker").textContent = c
    ? `// SESSION ${c.id.slice(0, 6).toUpperCase()} · ${pad(runs)} RUN${runs === 1 ? "" : "S"}`
    : "// NEW SESSION";
}

function stamp(seconds) {
  const d = new Date(seconds * 1000);
  const today = d.toDateString() === new Date().toDateString();
  return today
    ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })
    : d.toLocaleDateString([], { month: "short", day: "2-digit" }).toUpperCase();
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
  $("recent-count").textContent = `[${chats.length}]`;
  $("rail-count").textContent = pad(chats.length);
  $("chats-empty").hidden = chats.length > 0;
  const list = $("chat-list");
  list.innerHTML = "";
  for (const c of chats) {
    const li = document.createElement("li");
    li.className = "run-item" + (c.id === state.chat?.id ? " active" : "");
    // Absolute scale (same as the rubric): each run had its own target, so don't judge it by today's.
    const tone = c.score >= 9 ? "pass" : c.score <= 6 ? "fail" : "";
    const score = c.score != null ? `<span class="pill ${tone}">${Number(c.score).toFixed(1)}</span>` : "";
    const runs = `<span>${pad(c.runs)} RUN${c.runs === 1 ? "" : "S"}</span>`;
    li.innerHTML = `
      <button type="button" class="run-open" title="${escapeHtml(c.preview || c.title)}">
        <span class="run-title">${escapeHtml(c.title)}</span>
        <span class="run-meta"><span>${stamp(c.updated_at)}</span>${runs}${score}</span>
      </button>
      <button type="button" class="run-del" aria-label="Delete run" title="Delete">
        <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M3 4.5h10M6.5 4.5V3h3v1.5M5 4.5l.6 8.5h4.8l.6-8.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="square"/></svg>
      </button>`;
    li.querySelector(".run-open").onclick = () => openChat(c.id);
    li.querySelector(".run-del").onclick = (e) => { e.stopPropagation(); deleteChat(c); };
    list.append(li);
  }
}

function newChat() {
  if (state.running) return;
  state.chat = null;
  state.runIndex = 0;
  history.replaceState(null, "", location.pathname);
  resetView();
  $("prompt").value = "";
  onPromptInput();
  renderSessionHead();
  renderPager();
  log.standby();
  loadChats();
  if (narrow()) closeOverlays();
  $("stage").scrollTo({ top: 0 });
  $("prompt").focus();
}

async function openChat(id) {
  if (state.running) return;
  try {
    state.chat = await api(`/api/chats/${id}`);
  } catch {
    return newChat(); // deleted or unknown: start fresh
  }
  history.replaceState(null, "", `#chat=${id}`);
  renderSessionHead();
  showRun(state.chat.runs.length - 1);
  loadChats();
  if (narrow()) closeOverlays();
}

async function deleteChat(chat) {
  if (state.running || !confirm(`Delete "${chat.title}"? This can't be undone.`)) return;
  await api(`/api/chats/${chat.id}`, { method: "DELETE" }).catch(() => {});
  if (state.chat?.id === chat.id) newChat();
  else loadChats();
}

// After a run, pull the saved chat so the pager, header and rail match what's stored.
async function syncChat() {
  if (!state.chat) return;
  try { state.chat = await api(`/api/chats/${state.chat.id}`); } catch { return; }
  state.runIndex = state.chat.runs.length - 1;
  renderSessionHead();
  renderPager();
  loadChats();
}

function renderPager(pending = false) {
  const runs = state.chat?.runs.length ?? 0;
  const total = runs + (pending && state.running ? 1 : 0);
  $("run-pager").hidden = total < 1;
  $("run-label").textContent = total ? `RUN ${pad(state.runIndex + 1)}/${pad(total)}` : "";
  $("run-prev").disabled = state.running || state.runIndex <= 0;
  $("run-next").disabled = state.running || state.runIndex >= runs - 1;
}

// Rebuild a saved run by replaying its stored steps through the live event handler.
function showRun(i) {
  const run = state.chat?.runs[i];
  resetView();
  state.runIndex = Math.max(0, i);
  renderPager();
  log.reset();
  if (!run) { log.standby(); return; }

  const s = run.settings;
  $("prompt").value = run.prompt;
  onPromptInput();
  state.target = s.target_score;
  state.maxRounds = s.max_rounds;
  $("temperature").value = s.temperature;
  if (state.models.some((m) => m.name === s.model)) picker.setValue(s.model);
  renderLoopControls();
  renderTemperature();

  state.replaying = true;
  try {
    log.init(s, run.prompt, run.created_at, `run ${pad(i + 1)}/${pad(state.chat.runs.length)}`);
    for (const step of run.steps) {
      handleEvent({ type: "start", node: step.node, index: step.index, mode: step.mode });
      handleEvent({ type: "done", ...step });
    }
    if (run.outcome) handleEvent({ type: "end", ...run.outcome });
    else if (run.steps.length) {
      state.failed = run.status === "error";
      $("progress").textContent = state.failed ? "Failed" : "Stopped";
      log.note(state.failed ? "// RUN FAILED" : "// RUN STOPPED before completion");
    }
  } finally {
    state.replaying = false;
  }
  $("copy-trace").disabled = !run.steps.length;
  if (state.drafts.length) selectDraft(state.finalIndex ?? state.drafts.length);
  else { setPreview(""); $("pipeline").hidden = run.steps.length > 0; renderOutcomeBadge(); }
  $("stage").scrollTo({ top: 0 });
}

$("new-chat").onclick = newChat;
$("run-prev").onclick = () => showRun(state.runIndex - 1);
$("run-next").onclick = () => showRun(state.runIndex + 1);

/* ═════════════════ Panels ═════════════════ */
function setPanel(name, open, persist = true) {
  document.body.classList.toggle(`${name}-open`, open);
  $(name === "rail" ? "tab-recent" : "tab-console").setAttribute("aria-pressed", String(open));
  if (persist && !narrow()) localStorage.setItem(`${name}Open`, open ? "1" : "0");
}

function closeOverlays() {
  setPanel("rail", false, false);
  setPanel("console", false, false);
}

function initPanels() {
  const pref = (key, fallback) => {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === "1";
  };
  setPanel("rail", !narrow() && pref("railOpen", window.innerWidth >= 1200), false);
  setPanel("console", !narrow() && pref("consoleOpen", window.innerWidth >= 1280), false);

  const toggle = (name, other) => {
    const open = !document.body.classList.contains(`${name}-open`);
    if (open && narrow()) setPanel(other, false, false);
    setPanel(name, open);
  };
  $("tab-recent").onclick = () => toggle("rail", "console");
  $("tab-console").onclick = () => toggle("console", "rail");
  $("tab-workspace").onclick = () => {
    if (narrow()) closeOverlays();
    $("stage").scrollTo({ top: 0, behavior: "smooth" });
  };
  $("stage").addEventListener("mousedown", () => { if (narrow()) closeOverlays(); });
}

/* ═════════════════ Keys & boot ═════════════════ */
$("generate").onclick = () => (state.running ? finishNow() : generate());

document.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    if (!state.running) generate();
  } else if (e.key === "Escape" && !picker.open) {
    if (state.running) finishNow();
    else if (narrow()) closeOverlays();
  }
});

async function init() {
  initControls();
  initPanels();
  picker.init();
  log.standby();
  setAgentMode("idle");
  await loadModels();
  const id = new URLSearchParams(location.hash.slice(1)).get("chat");
  if (id) await openChat(id);
  else loadChats();
}

init();
