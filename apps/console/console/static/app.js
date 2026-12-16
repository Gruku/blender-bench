"use strict";

// --- Small helpers ---------------------------------------------------------
const $ = (sel) => document.querySelector(sel);

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k === "html") node.innerHTML = v;
    else if (v !== null && v !== undefined) node.setAttribute(k, v);
  }
  for (const c of [].concat(children)) {
    if (c) node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return node;
}

async function api(path, opts) {
  const res = await fetch(path, opts);
  let body = null;
  try { body = await res.json(); } catch (_) { /* ignore */ }
  return { ok: res.ok, status: res.status, body };
}

function fmtCost(v) {
  if (v === null || v === undefined) return "$0.00";
  return "$" + Number(v).toFixed(4);
}
function fmtNum(v) {
  return (v === null || v === undefined) ? "0" : String(v);
}
function plural(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}
function getChecked(sel) {
  return Array.from(
    document.querySelectorAll(`${sel} input[type="checkbox"]:checked`)
  ).map((c) => c.value);
}

let taskCatalog = [];
let contestantCatalog = [];
const MODE_LABELS = { full: "Full", oneshot: "One-shot", "3d": "3D-only" };

// --- Status strip ----------------------------------------------------------
let elapsedTimer = null;

function stopElapsed() {
  if (elapsedTimer) { clearInterval(elapsedTimer); elapsedTimer = null; }
}

// startMs: epoch-ms to count elapsed from, or null.
function setStrip(state, text, startMs) {
  const strip = $("#status-strip");
  strip.dataset.state = state;
  $("#status-text").textContent = text;
  const timerEl = $("#status-timer");
  stopElapsed();
  if (state === "running" && startMs) {
    const tick = () => {
      const s = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
      const mm = String(Math.floor(s / 60)).padStart(2, "0");
      const ss = String(s % 60).padStart(2, "0");
      timerEl.textContent = `${mm}:${ss}`;
    };
    tick();
    elapsedTimer = setInterval(tick, 1000);
  } else {
    timerEl.textContent = "";
  }
}

// --- Queue: single polling loop -------------------------------------------
let queueTimer = null;
let runObservedId = null;   // job id currently observed running
let runObservedStart = null; // client-side ms when we first saw it running

function stopQueueTimer() {
  if (queueTimer) { clearInterval(queueTimer); queueTimer = null; }
}

function jobLabel(j) {
  if (j.type && j.type !== "eval") return `${j.type.toUpperCase()} · ${j.run_id || (j.subject && j.subject.run_id) || ""}`;
  const rep = Number.isInteger(j.rep) ? ` r${j.rep}` : "";
  return `${j.task} × ${j.contestant} · ${MODE_LABELS[j.mode] || j.mode}${rep}`;
}

function renderStripFromQueue(q) {
  const running = q.running;
  const pending = q.counts ? q.counts.pending : 0;
  if (running) {
    if (runObservedId !== running.id) {
      runObservedId = running.id;
      runObservedStart = Date.now();
    }
    const extra = pending > 0 ? ` · ${pending} queued` : "";
    setStrip("running", `Running — ${jobLabel(running)}${extra}`, runObservedStart);
  } else {
    runObservedId = null;
    runObservedStart = null;
    if (pending > 0) setStrip("idle", `${pending} queued`, null);
    else setStrip("idle", "Idle", null);
  }
}

function pendingRow(j, pos) {
  return el("div", { class: "queue-job" }, [
    el("span", { class: "queue-pos mono", text: String(pos) }),
    el("span", { class: "queue-job-label mono", text: jobLabel(j) }),
  ]);
}

function doneRow(j) {
  const label = el("span", { class: "queue-job-label mono", text: jobLabel(j) });
  const badge = statusBadge(j.status);
  if (j.run_id) {
    const btn = el("button", { class: "queue-job queue-job-link", type: "button" }, [label, badge]);
    if (j.error && j.status !== "ok") btn.title = j.error;
    btn.addEventListener("click", () => openDetail(j.run_id));
    return btn;
  }
  const row = el("div", { class: "queue-job" }, [label, badge]);
  if (j.error && j.status !== "ok") row.title = j.error;
  return row;
}

function renderQueue(q) {
  const counts = q.counts || { pending: 0, done: 0, running: 0, total: 0 };

  const prog = $("#queue-progress");
  if (counts.total === 0) {
    prog.textContent = "No jobs queued yet.";
  } else {
    prog.textContent = `${counts.done}/${counts.total} done · ${counts.pending} pending`;
  }

  const runWrap = $("#queue-running");
  runWrap.textContent = "";
  if (q.running) {
    runWrap.hidden = false;
    runWrap.appendChild(el("span", { class: "queue-run-dot", "aria-hidden": "true" }));
    runWrap.appendChild(el("span", { class: "queue-run-label mono", text: jobLabel(q.running) }));
    const prog = q.running.progress;
    if (prog && prog.activity) {
      let act = prog.activity;
      if (prog.streaming_tokens_out != null) act += ` · ${prog.streaming_tokens_out} tok`;
      else if (prog.streaming_tokens_est != null) act += ` · ≈${prog.streaming_tokens_est} tok`;
      runWrap.appendChild(el("span", { class: "ms-tag", text: act }));
    }
    runWrap.appendChild(statusBadge("running"));
  } else {
    runWrap.hidden = true;
  }

  const pend = $("#queue-pending");
  pend.textContent = "";
  const pj = q.pending || [];
  if (pj.length === 0) {
    pend.appendChild(el("p", { class: "empty-state", text: "Nothing pending." }));
  } else {
    pj.forEach((j, i) => pend.appendChild(pendingRow(j, i + 1)));
  }

  const doneWrap = $("#queue-done");
  doneWrap.textContent = "";
  const dj = (q.done || []).slice().reverse(); // most recent first
  if (dj.length === 0) {
    doneWrap.appendChild(el("p", { class: "empty-state", text: "No finished jobs yet." }));
  } else {
    dj.forEach((j) => doneWrap.appendChild(doneRow(j)));
  }
}

// Fetch queue once; render strip + queue panel. Returns whether work is active.
async function refreshQueue() {
  const { ok, body } = await api("/api/queue");
  if (!ok || !body) return false;
  renderQueue(body);
  renderStripFromQueue(body);
  const pending = body.counts ? body.counts.pending : 0;
  return !!body.running || pending > 0;
}

// Start the single ~2s poll if not already running.
function ensureQueuePolling() {
  if (queueTimer) return;
  queueTimer = setInterval(async () => {
    const active = await refreshQueue();
    if (!active) {
      stopQueueTimer();
      await loadRuns(); // queue drained — surface the finished runs
    }
  }, 2000);
}

// --- Inline messages -------------------------------------------------------
function showMessage(node, text, cls) {
  node.className = "inline-message" + (cls ? " " + cls : "");
  node.textContent = text;
  node.hidden = false;
}
function hideMessage(node) { node.hidden = true; node.textContent = ""; }

// --- Contestants -----------------------------------------------------------
function contestantRow(c) {
  const remove = el("button", {
    class: "btn-remove", type: "button",
    title: `Remove ${c.slug}`, "aria-label": `Remove contestant ${c.slug}`,
  }, "×");
  remove.addEventListener("click", () => removeContestant(c.slug, remove));
  return el("tr", {}, [
    el("td", { class: "col-mono", text: c.slug }),
    el("td", { class: "col-mono" }, [c.model, " ", routePill(c.provider_route)]),
    el("td", {}, [el("span", { class: "pill" + (c.vision ? " pill-yes" : ""), text: c.vision ? "yes" : "no" })]),
    el("td", { class: "col-mono", text: c.reasoning ? JSON.stringify(c.reasoning) : "—" }),
    el("td", { class: "col-action" }, [remove]),
  ]);
}

// Encode a slug for a URL path, keeping the slashes literal so the backend's
// {slug:path} route matches (slugs look like "sonnet-5/raw/think-high").
function encodeSlugPath(slug) {
  return String(slug).split("/").map(encodeURIComponent).join("/");
}

async function removeContestant(slug, btn) {
  if (!window.confirm(`Remove contestant ${slug}?`)) return;
  const { ok, status } = await api(
    `/api/contestants/${encodeSlugPath(slug)}`, { method: "DELETE" }
  );
  if (!ok) {
    const row = btn.closest("tr");
    const note = status === 404 ? "Already gone — refreshing." : "Could not remove.";
    if (row) {
      const cell = btn.closest("td") || row.lastElementChild;
      cell.appendChild(el("span", { class: "row-note", text: ` ${note}` }));
    }
    if (status === 404) await loadContestants();
    return;
  }
  const row = btn.closest("tr");
  if (row) row.remove();
  // Refresh table + the launch/batch contestant checklist.
  await loadContestants();
}

async function loadContestants() {
  const { body } = await api("/api/contestants");
  const tbody = $("#contestants-body");
  tbody.textContent = "";
  if (!body || body.length === 0) {
    tbody.appendChild(el("tr", { class: "empty-row" }, [
      el("td", { colspan: "5", text: "No contestants yet — add one below." }),
    ]));
  } else {
    body.forEach((c) => tbody.appendChild(contestantRow(c)));
  }
  renderContestantChecklist(body || []);
}

function parseReasoning(raw) {
  const s = (raw || "").trim();
  if (!s) return null;
  const idx = s.indexOf(":");
  if (idx === -1) return null;
  const key = s.slice(0, idx).trim();
  const val = s.slice(idx + 1).trim();
  if (!key) return null;
  return { [key]: val };
}

async function submitContestant(ev) {
  ev.preventDefault();
  const errNode = $("#contestant-error");
  hideMessage(errNode);
  const payload = {
    slug: $("#c-slug").value.trim(),
    model: $("#c-model").value.trim(),
    vision: $("#c-vision").checked,
    reasoning: parseReasoning($("#c-reasoning").value),
  };
  const { ok, status, body } = await api("/api/contestants", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (status === 409) {
    errNode.className = "inline-error";
    errNode.textContent = "That slug already exists.";
    errNode.hidden = false;
    return;
  }
  if (!ok) {
    errNode.className = "inline-error";
    errNode.textContent = (body && body.error) || "Could not add contestant.";
    errNode.hidden = false;
    return;
  }
  // Prepend new row, clear form.
  const tbody = $("#contestants-body");
  const emptyRow = tbody.querySelector(".empty-row");
  if (emptyRow) emptyRow.remove();
  tbody.insertBefore(contestantRow(body), tbody.firstChild);
  $("#contestant-form").reset();
  resetAutofill();
  closeModelResults();
  // Refresh the contestant checklist so the new contestant is selectable.
  await loadContestants();
}

// --- Model catalog combobox ------------------------------------------------
let modelDebounce = null;
let modelResults = [];      // current slim model rows
let modelActive = -1;       // highlighted index, -1 = none
let modelReqSeq = 0;        // guards out-of-order fetch responses

// Base slug (without any /think-<level> suffix) last set from a catalog pick.
// The effort <select> recomputes the suffix from this, so a hand-edited slug
// beyond the suffix isn't clobbered.
let effortBaseSlug = "";

// Full gateway effort ladder (richest -> leanest); the fallback when a picked
// model is reasoning-capable but reports no explicit supported_efforts list.
const GATEWAY_EFFORTS = ["max", "xhigh", "high", "medium", "low", "minimal"];
// Matches any /think-<level> suffix for the current gateway ladder.
const THINK_SUFFIX_RE = new RegExp(`/think-(?:${GATEWAY_EFFORTS.join("|")})$`);

// Canonical identity is model + reasoning, so a catalog pick starts with the
// model segment (the backend normalizes legacy slugs too).
function slugFromId(id) {
  return String(id || "").split("/").pop() || "";
}

function stripThink(slug) {
  return String(slug || "").replace(THINK_SUFFIX_RE, "");
}

// Rebuild the effort <select> from a model's reasoning capability. The options
// come from `supported_efforts` (falling back to the full gateway ladder), and
// `none` is offered only when reasoning isn't mandatory. Returns the level the
// select should default to.
function populateEffortOptions(reasoning) {
  const select = $("#c-effort");
  const efforts = (reasoning && Array.isArray(reasoning.supported_efforts) && reasoning.supported_efforts.length)
    ? reasoning.supported_efforts
    : GATEWAY_EFFORTS;
  const mandatory = !!(reasoning && reasoning.mandatory);
  select.textContent = "";
  if (!mandatory) select.appendChild(el("option", { value: "none", text: "none" }));
  for (const level of efforts) {
    select.appendChild(el("option", { value: level, text: level }));
  }
  // Mandatory reasoning defaults to the model's default effort (or richest
  // offered); otherwise leave reasoning off until the operator opts in.
  const fallback = efforts.includes("high") ? "high" : efforts[0];
  const initial = mandatory ? ((reasoning && reasoning.default_effort) || fallback) : "none";
  select.value = initial;
  return initial;
}

// Apply the current reasoning-effort selection: drive the reasoning field and
// auto-manage the /think-<level> slug suffix (only when the slug still matches
// the base we set, so we never clobber a hand-edited slug).
function applyEffort() {
  const level = $("#c-effort").value;
  const reasoningInput = $("#c-reasoning");
  const slugEl = $("#c-slug");
  const managed = effortBaseSlug && stripThink(slugEl.value.trim()) === effortBaseSlug;
  if (level && level !== "none") {
    reasoningInput.value = `effort:${level}`;
    if (managed) slugEl.value = `${effortBaseSlug}/think-${level}`;
  } else {
    if (managed) slugEl.value = effortBaseSlug;
    // Clear only an effort-driven reasoning value; keep a custom override.
    if (/^effort:(\w+)$/.test(reasoningInput.value.trim())) {
      reasoningInput.value = "";
    }
  }
}

// Reset the auto-fill affordances to their pristine state (after form reset).
function resetAutofill() {
  effortBaseSlug = "";
  $("#c-vision-hint").hidden = true;
  $("#c-effort-field").hidden = true;
  $("#c-effort").value = "none";
  const inspect = $("#c-model-inspect");
  inspect.hidden = true;
  inspect.textContent = "";
}

function fmtMtok(priceStr) {
  // OpenRouter prices are USD per token as strings; show $/Mtok.
  const n = Number(priceStr);
  if (!priceStr || Number.isNaN(n)) return null;
  const per = n * 1e6;
  if (per === 0) return "free";
  const digits = per < 1 ? 3 : 2;
  return `$${per.toFixed(digits)}/Mtok`;
}

function modelHint(m) {
  const parts = [];
  if (m.context_length) parts.push(`${(m.context_length / 1000).toFixed(0)}k ctx`);
  const p = fmtMtok(m.prompt_price);
  const c = fmtMtok(m.completion_price);
  if (p && c) parts.push(`${p} in · ${c} out`);
  else if (p) parts.push(`${p} in`);
  return parts.join(" · ");
}

function closeModelResults() {
  const box = $("#model-results");
  box.hidden = true;
  box.textContent = "";
  modelResults = [];
  modelActive = -1;
  $("#c-model").setAttribute("aria-expanded", "false");
}

function renderModelResults() {
  const box = $("#model-results");
  box.textContent = "";
  modelResults.forEach((m, i) => {
    const row = el("div", {
      class: "combobox-option" + (i === modelActive ? " is-active" : ""),
      role: "option",
      "aria-selected": i === modelActive ? "true" : "false",
    }, [
      el("span", { class: "combo-id mono", text: m.id }),
      m.name ? el("span", { class: "combo-name", text: m.name }) : null,
    ]);
    const hint = modelHint(m);
    if (hint) row.appendChild(el("span", { class: "combo-hint mono", text: hint }));
    // Which API a contestant on this model would run through (anthropic/* -> Anthropic API,
    // openai/* -> OpenAI API, google/* -> Google API, else OpenRouter).
    const pill = routePill(m.provider_route);
    if (pill) row.appendChild(pill);
    row.addEventListener("mousedown", (e) => {
      e.preventDefault(); // keep focus; avoid blur closing before click
      chooseModel(m);
    });
    box.appendChild(row);
  });
  box.hidden = false;
  $("#c-model").setAttribute("aria-expanded", "true");
}

function showModelNote(text, cls) {
  const box = $("#model-results");
  box.textContent = "";
  box.appendChild(el("div", { class: "combobox-note" + (cls ? " " + cls : ""), text }));
  box.hidden = false;
  modelResults = [];
  modelActive = -1;
}

function chooseModel(m) {
  $("#c-model").value = m.id;
  const slug = $("#c-slug");
  if (!slug.value.trim()) slug.value = slugFromId(m.id);
  // Remember the base slug (sans /think- suffix) so the effort select can
  // recompute the suffix without clobbering a hand-edited slug.
  effortBaseSlug = stripThink(slug.value.trim());

  // Vision: auto from the catalog (user can still toggle).
  $("#c-vision").checked = !!m.supports_vision;
  $("#c-vision-hint").hidden = false;

  // Reasoning effort: reveal the select only when the model supports it, and
  // drive its options from the model's advertised effort ladder.
  const effortField = $("#c-effort-field");
  if (m.supports_reasoning) {
    effortField.hidden = false;
    populateEffortOptions(m.reasoning);
  } else {
    effortField.hidden = true;
    $("#c-effort").value = "none";
  }
  applyEffort();

  renderModelInspect(m);
  closeModelResults();
  $("#c-model").focus();
}

// Render the selected model's key metadata so the operator can sanity-check
// pricing and capabilities before committing to a (possibly costly) batch.
function renderModelInspect(m) {
  const box = $("#c-model-inspect");
  box.textContent = "";
  const rows = [];
  const add = (label, value) => { if (value) rows.push([label, value]); };

  // The backend's routing answer (harness provider_route); never re-derived here.
  const route = m.provider_route;
  add("API", ROUTE_API_DETAIL[route] || "OpenRouter");
  const pin = fmtMtok(m.prompt_price);
  const pout = fmtMtok(m.completion_price);
  if (pin || pout) add("Price", `${pin || "?"} in · ${pout || "?"} out`);
  const lc = m.long_context;
  if (lc) {
    add("Long prompt", `over ${Math.round(lc.threshold_tokens / 1000)}k prompt tokens: `
      + `${fmtMtok(lc.prompt_price) || "?"} in · ${fmtMtok(lc.completion_price) || "?"} out (whole request)`);
  }
  const cr = fmtMtok(m.cache_read_price);
  const cw = fmtMtok(m.cache_write_price);
  if (cr || cw) add("Cache", `${cr || "—"} read · ${cw || "—"} write`);
  if (m.context_length) add("Context", `${(m.context_length / 1000).toFixed(0)}k tokens`);
  if (m.max_completion_tokens) add("Max out", `${(m.max_completion_tokens / 1000).toFixed(0)}k tokens`);
  add("Vision", m.supports_vision ? "yes" : "no");
  if (m.reasoning) {
    const parts = [m.reasoning.supported_efforts.join(", ")];
    if (m.reasoning.default_effort) parts.push(`default ${m.reasoning.default_effort}`);
    if (m.reasoning.mandatory) parts.push("always on");
    add("Reasoning", parts.join(" · "));
  } else {
    add("Reasoning", "not supported");
  }
  add("Knowledge cutoff", m.knowledge_cutoff);

  if (!rows.length) { box.hidden = true; return; }
  for (const [label, value] of rows) {
    box.appendChild(el("div", { class: "inspect-row" }, [
      el("span", { class: "inspect-label", text: label }),
      el("span", { class: "inspect-value mono", text: value }),
    ]));
  }
  box.hidden = false;
}

async function fetchModels(q) {
  const seq = ++modelReqSeq;
  showModelNote("Searching…", "is-loading");
  const { ok, status, body } = await api(
    `/api/models?search=${encodeURIComponent(q)}&limit=20`
  );
  if (seq !== modelReqSeq) return; // a newer keystroke superseded this one
  if (status === 502) {
    showModelNote("Couldn't load the OpenRouter catalog — you can still type a model id.", "is-error");
    return;
  }
  if (!ok || !Array.isArray(body)) {
    showModelNote("Couldn't load the OpenRouter catalog — you can still type a model id.", "is-error");
    return;
  }
  modelResults = body;
  modelActive = -1;
  if (!body.length) {
    showModelNote("No models match.", "");
    return;
  }
  renderModelResults();
}

function onModelInput() {
  const q = $("#c-model").value.trim();
  if (modelDebounce) clearTimeout(modelDebounce);
  if (!q) { closeModelResults(); return; }
  modelDebounce = setTimeout(() => fetchModels(q), 250);
}

function moveModelActive(delta) {
  if (!modelResults.length) return;
  modelActive = (modelActive + delta + modelResults.length) % modelResults.length;
  renderModelResults();
  const box = $("#model-results");
  const activeEl = box.querySelector(".combobox-option.is-active");
  if (activeEl) activeEl.scrollIntoView({ block: "nearest" });
}

function onModelKeydown(e) {
  const box = $("#model-results");
  const open = !box.hidden && modelResults.length > 0;
  if (e.key === "ArrowDown") {
    if (!open) { onModelInput(); return; }
    e.preventDefault(); moveModelActive(1);
  } else if (e.key === "ArrowUp") {
    if (!open) return;
    e.preventDefault(); moveModelActive(-1);
  } else if (e.key === "Enter") {
    if (open && modelActive >= 0) {
      e.preventDefault();
      chooseModel(modelResults[modelActive]);
    }
  } else if (e.key === "Escape") {
    if (!box.hidden) { e.stopPropagation(); closeModelResults(); }
  }
}

function wireModelCombobox() {
  const input = $("#c-model");
  input.addEventListener("input", onModelInput);
  input.addEventListener("keydown", onModelKeydown);
  $("#c-effort").addEventListener("change", applyEffort);
  document.addEventListener("click", (e) => {
    if (!$("#model-combobox").contains(e.target)) closeModelResults();
  });
}

// --- Launch: multi-select lists -------------------------------------------
function reasoningTag(r) {
  if (!r || typeof r !== "object") return null;
  try {
    const parts = Object.entries(r).map(([k, v]) => `${k}:${v}`);
    return parts.length ? parts.join(" ") : null;
  } catch (_) { return null; }
}

function msRow(value, labelText, tagText) {
  const cb = el("input", { type: "checkbox", value });
  cb.addEventListener("change", updateLaunchCount);
  const row = el("label", { class: "ms-row" }, [
    cb,
    el("span", { class: "ms-label", text: labelText }),
  ]);
  if (tagText) row.appendChild(el("span", { class: "ms-tag mono", text: tagText }));
  return row;
}

async function loadTasks() {
  const { body } = await api("/api/tasks");
  taskCatalog = body || [];
  renderTaskList();
}

// Archived / calibration tasks are hidden from the picker unless the operator
// asks for them (they stay runnable and are always kept once checked).
function renderTaskList() {
  const list = $("#tasks-list");
  const showRetired = $("#tasks-show-retired").checked;
  const prev = getChecked("#tasks-list");
  list.textContent = "";
  const broken = taskCatalog.filter((t) => t.load_error);
  const items = taskCatalog.filter(
    (t) => !t.load_error && (showRetired || !t.status || t.status === "active" || prev.includes(t.id)),
  );
  broken.forEach((t) => {
    list.appendChild(el("p", {
      class: "empty-state",
      text: `Task ${t.id} failed to load: ${t.load_error}`,
    }));
  });
  if (!items.length) {
    list.appendChild(el("p", { class: "empty-state", text: "No tasks found." }));
  } else {
    items.forEach((t) => {
      const label = t.status && t.status !== "active" ? `${t.title} [${t.status}]` : t.title;
      const row = msRow(t.id, label, `d${t.difficulty}/r${t.rigidity}`);
      if (prev.includes(t.id)) row.querySelector("input").checked = true;
      if (t.status && t.status !== "active") row.dataset.status = t.status;
      list.appendChild(row);
    });
  }
  updateLaunchCount();
}

function renderContestantChecklist(list) {
  contestantCatalog = list;
  const wrap = $("#contestants-select-list");
  const prev = getChecked("#contestants-select-list");
  wrap.textContent = "";
  if (!list.length) {
    wrap.appendChild(el("p", { class: "empty-state", text: "No contestants yet — add one below." }));
  } else {
    list.forEach((c) => {
      const row = msRow(c.slug, c.slug, reasoningTag(c.reasoning));
      if (prev.includes(c.slug)) row.querySelector("input").checked = true;
      wrap.appendChild(row);
    });
  }
  updateLaunchCount();
}

function updateLaunchCount() {
  const tasks = getChecked("#tasks-list");
  const contestants = getChecked("#contestants-select-list");
  const mode = $("#launch-mode").value;
  const node = $("#launch-count");
  const n = tasks.length * contestants.length;
  if (tasks.length === 0 && contestants.length === 0) {
    node.textContent = "No tasks selected — pick tasks and contestants to queue runs.";
  } else if (tasks.length === 0) {
    node.textContent = "No tasks selected — pick at least one task.";
  } else if (contestants.length === 0) {
    node.textContent = "No contestants selected — pick at least one contestant.";
  } else {
    const byId = new Map(taskCatalog.map((task) => [task.id, task]));
    const unsupportedTasks = tasks.filter((id) => {
      const task = byId.get(id);
      const modes = task && Array.isArray(task.modes) ? task.modes : ["full", "oneshot"];
      return !modes.includes(mode);
    });
    const unsupported = unsupportedTasks.length * contestants.length;
    // Reference-image tasks cannot run on non-vision contestants; the server
    // skips those pairs (reason no_vision) rather than failing mid-queue.
    const visionOf = new Map(contestantCatalog.map((c) => [c.slug, !!c.vision]));
    const noVision = tasks.filter((id) => {
      const task = byId.get(id);
      const modes = task && Array.isArray(task.modes) ? task.modes : ["full", "oneshot"];
      return task && task.has_references && modes.includes(mode);
    }).length * contestants.filter((slug) => visionOf.get(slug) === false).length;
    const supported = n - unsupported - noVision;
    node.textContent = `Queue ${plural(supported, "run")} in ${MODE_LABELS[mode]}` +
      (unsupported ? ` · ${plural(unsupported, "N/A combination")} will be skipped` : "") +
      (noVision ? ` · ${plural(noVision, "combination")} skipped: reference-image task needs a vision model` : "");
  }
  $("#queue-btn").disabled = n === 0;
}

function wireSelectAll() {
  $("#tasks-show-retired").addEventListener("change", renderTaskList);
  document.querySelectorAll(".multiselect").forEach((ms) => {
    const list = ms.querySelector(".ms-list");
    ms.querySelectorAll("[data-act]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const on = btn.dataset.act === "all";
        list.querySelectorAll('input[type="checkbox"]').forEach((cb) => { cb.checked = on; });
        updateLaunchCount();
      });
    });
  });
}

async function queueRuns() {
  const msg = $("#launch-message");
  hideMessage(msg);
  const tasks = getChecked("#tasks-list");
  const contestants = getChecked("#contestants-select-list");
  const mode = $("#launch-mode").value;
  if (!tasks.length || !contestants.length) {
    showMessage(msg, "Pick at least one task and one contestant first.", "");
    return;
  }
  const { ok, status, body } = await api("/api/batch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tasks, contestants, mode }),
  });
  if (status === 400) {
    const err = (body && body.error) || "";
    if (/key/i.test(err)) {
      // Each provider route needs its own key (anthropic/* -> ANTHROPIC_API_KEY,
      // openai/* -> OPENAI_API_KEY, everything else -> OPENROUTER_API_KEY);
      // the backend names which.
      const vars = Array.isArray(body && body.missing_keys)
        ? body.missing_keys.map((m) => m.env_var).filter(Boolean)
        : [];
      const fix = vars.length ? vars.join(" and ") : "the provider API key";
      showMessage(msg, `${err}. Set ${fix} and restart the console.`, "");
    } else {
      showMessage(msg, err || "Pick at least one task and one contestant.", "");
    }
    return;
  }
  if (status === 404) {
    const ut = (body && body.unknown_tasks) || [];
    const uc = (body && body.unknown_contestants) || [];
    const parts = [];
    if (ut.length) parts.push(`unknown task(s): ${ut.join(", ")}`);
    if (uc.length) parts.push(`unknown contestant(s): ${uc.join(", ")}`);
    showMessage(msg, parts.join(" · ") || "Unknown task or contestant.", "");
    return;
  }
  if (!ok) {
    showMessage(msg, (body && body.error) || "Could not queue runs.", "");
    return;
  }
  const n = body.enqueued || 0;
  const skipped = Array.isArray(body.skipped) ? body.skipped : [];
  const counts = skipped.reduce((acc, item) => {
    acc[item.reason] = (acc[item.reason] || 0) + 1;
    return acc;
  }, {});
  const notes = [];
  if (counts.unsupported) notes.push(`${plural(counts.unsupported, "N/A combination")} skipped`);
  if (counts.no_vision) notes.push(`${plural(counts.no_vision, "combination")} skipped: reference-image task needs a vision model`);
  if (counts.invalid_inputs) notes.push(`${plural(counts.invalid_inputs, "combination")} skipped: task input files invalid (${skipped.find((s) => s.reason === "invalid_inputs").detail})`);
  if (counts.successful) notes.push(`${plural(counts.successful, "successful run")} skipped`);
  if (counts.active) notes.push(`${plural(counts.active, "active run")} skipped`);
  showMessage(
    msg,
    `Queued ${plural(n, "run")} in ${MODE_LABELS[mode]}.` +
      (notes.length ? ` ${notes.join(" · ")}.` : ""),
    "is-info",
  );
  await refreshQueue();
  ensureQueuePolling();
}

async function clearQueue() {
  await api("/api/queue/clear", { method: "POST" });
  await refreshQueue();
}

// --- Runs list -------------------------------------------------------------
function statusBadge(status) {
  // "refused" (the model declined) is shown like a failure: never ok-styled.
  const cls = status === "ok" ? "badge-ok"
    : status === "error" || status === "refused" ? "badge-error"
    : status === "running" ? "badge-running" : "";
  return el("span", { class: "badge " + cls, text: status || "?" });
}

// Which API a run used; null (renders nothing) for runs recorded before the field existed.
const ROUTE_LABELS = { anthropic: "Anthropic API", openai: "OpenAI API", google: "Google API", openrouter: "OpenRouter" };
const ROUTE_API_DETAIL = {
  anthropic: "Anthropic API (direct, Anthropic rates)",
  openai: "OpenAI API (direct, OpenAI rates)",
  google: "Google API (direct: Gemini API or Vertex AI, Google rates)",
  openrouter: "OpenRouter",
};
function routePill(route) {
  const label = ROUTE_LABELS[route];
  return label ? el("span", { class: "pill", text: label }) : null;
}


function runCard(r) {
  const card = el("button", { class: "run-card", type: "button" });
  let thumb;
  if (r.has_hero) {
    thumb = el("img", { class: "run-thumb", src: `/runs/${r.run_id}/renders/hero.png`, alt: `hero render for ${r.run_id}`, loading: "lazy" });
  } else {
    thumb = el("div", { class: "run-thumb run-thumb-empty", text: "no render" });
  }
  const meta = el("div", { class: "run-meta" }, [
    el("div", {}, [statusBadge(r.status), routePill(r.provider_route)].filter(Boolean)),
    el("div", { class: "run-slug", text: r.slug || "—" }),
    el("div", { class: "run-id", text: r.run_id }),
    el("div", { class: "run-stats" }, [
      el("span", { class: "stat", html: `done <b class="${r.done_declared ? "done-yes" : "done-no"}">${r.done_declared ? "✓" : "✗"}</b>` }),
      el("span", { class: "stat", html: `calls <b>${fmtNum(r.tool_calls)}</b>` }),
      el("span", { class: "stat stat-accent", html: `<b>${fmtCost(r.cost_usd)}</b>` }),
      el("span", { class: "stat", html: `cached <b>${fmtNum(r.cached_tokens)}</b>` }),
    ]),
  ]);
  card.appendChild(thumb);
  card.appendChild(meta);
  card.addEventListener("click", () => openDetail(r.run_id));
  return card;
}

async function loadRuns() {
  const { body } = await api("/api/runs");
  const list = $("#runs-list");
  list.textContent = "";
  if (!body || body.length === 0) {
    list.appendChild(el("p", { class: "empty-state", text: "No runs yet — queue one above." }));
    return;
  }
  body.forEach((r) => list.appendChild(runCard(r)));
}

// --- Run detail ------------------------------------------------------------
const METRIC_ORDER = [
  "status", "done_declared", "tool_calls", "turns", "cost_usd", "duration_s",
  "tokens_in", "tokens_out", "cached_tokens", "caching_enabled",
  "vision_used", "images_delivered", "model", "harness", "reasoning",
];

function metricTile(key, value, accent) {
  let v = value;
  if (value === null || value === undefined) v = "—";
  else if (typeof value === "boolean") v = value ? "yes" : "no";
  else if (typeof value === "object") v = JSON.stringify(value);
  else if (key === "cost_usd") v = fmtCost(value);
  return el("div", { class: "metric" + (accent ? " metric-accent" : "") }, [
    el("div", { class: "metric-k", text: key }),
    el("div", { class: "metric-v", text: String(v) }),
  ]);
}

async function openDetail(runId) {
  const overlay = $("#detail-overlay");
  const body = $("#detail-body");
  $("#detail-title").textContent = runId;
  body.textContent = "";
  body.appendChild(el("p", { class: "empty-state", text: "Loading…" }));
  overlay.hidden = false;

  const { ok, body: data } = await api(`/api/runs/${encodeURIComponent(runId)}`);
  body.textContent = "";
  if (!ok || !data) {
    body.appendChild(el("p", { class: "empty-state", text: "Could not load this run." }));
    return;
  }
  const m = data.metrics || {};
  const art = data.artifacts || {};

  if (art.hero) {
    body.appendChild(el("img", { class: "hero-full", src: art.hero, alt: `hero render for ${runId}` }));
  }

  const route = routePill(m.provider_route);
  if (route) body.appendChild(el("div", {}, [route]));

  // Key metrics
  const grid = el("div", { class: "metrics-grid" });
  METRIC_ORDER.forEach((k) => {
    if (k in m) grid.appendChild(metricTile(k, m[k], k === "cost_usd"));
  });
  body.appendChild(el("div", { class: "detail-section-title", text: "Metrics" }));
  body.appendChild(grid);

  // Errors (if any)
  if (Array.isArray(m.errors) && m.errors.length) {
    const errWrap = el("div", { class: "inline-error" }, [m.errors.map(String).join("; ")]);
    body.appendChild(errWrap);
  }

  // Capture block
  const cap = m.capture;
  if (cap && typeof cap === "object" && Object.keys(cap).length) {
    body.appendChild(el("div", { class: "detail-section-title", text: "Capture" }));
    const capGrid = el("div", { class: "metrics-grid" });
    Object.entries(cap).forEach(([k, v]) => capGrid.appendChild(metricTile(k, v, false)));
    body.appendChild(capGrid);
  }

  // Turntable
  if (Array.isArray(art.turntable) && art.turntable.length) {
    body.appendChild(el("div", { class: "detail-section-title", text: "Turntable" }));
    const strip = el("div", { class: "turntable-strip" });
    art.turntable.forEach((src, i) => strip.appendChild(el("img", { src, alt: `turntable frame ${i}`, loading: "lazy" })));
    body.appendChild(strip);
  }

  // Orbit render — the bench's camera orbit, played as a looping muted preview.
  if (art.orbit_video) {
    body.appendChild(el("div", { class: "detail-section-title", text: "Orbit" }));
    body.appendChild(el("video", {
      class: "orbit-video", src: art.orbit_video,
      controls: "", autoplay: "", loop: "", muted: "", playsinline: "",
    }));
  }

  // GLB link
  if (art.glb) {
    body.appendChild(el("div", {}, [el("a", { href: art.glb, download: "", text: "Download scene.glb" })]));
  }
  if (art.glb_preview) {
    body.appendChild(el("div", {}, [el("a", { href: art.glb_preview, download: "", text: "Download scene.preview.glb" })]));
  }
}

function closeDetail() { $("#detail-overlay").hidden = true; }

// --- Wire up ---------------------------------------------------------------
function init() {
  $("#contestant-form").addEventListener("submit", submitContestant);
  wireModelCombobox();
  $("#queue-btn").addEventListener("click", queueRuns);
  $("#launch-mode").addEventListener("change", updateLaunchCount);
  $("#clear-queue-btn").addEventListener("click", clearQueue);
  wireSelectAll();

  $("#detail-close").addEventListener("click", closeDetail);
  $("#detail-overlay").addEventListener("click", (e) => {
    if (e.target === $("#detail-overlay")) closeDetail();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("#detail-overlay").hidden) closeDetail();
  });

  loadContestants();
  loadTasks();
  loadRuns();

  // Reflect any in-progress/pending queue on load; resume the single poll if active.
  refreshQueue().then((active) => {
    if (active) ensureQueuePolling();
  });
}

document.addEventListener("DOMContentLoaded", init);
