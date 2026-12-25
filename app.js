const $ = (selector) => document.querySelector(selector);
const budgetInput = $("#decision-budget");
const budgetValue = $("#budget-value");
const trace = $("#trace");
const status = $("#run-status");
const runButton = $("#run-button");
const demoButton = $("#demo-button");
const runtimeChange = $("#runtime-change");
const approvalRow = $("#approval-row");
let runId = null;
let pollTimer = null;
let eventCount = 0;
let modelConnected = false;
let recordCache = [];
const presets = {
  product: {
    agent: "Signal Scout",
    definition: "You are a sharp product strategy agent. Find the signal in messy information, turn it into a practical brief, and explain tradeoffs plainly.",
    task: "Review onboarding feedback, create a focused product brief with the biggest opportunity and next steps, then share a short team update.",
  },
  launch: {
    agent: "Launch Planner",
    definition: "You are a pragmatic launch planning agent. Find evidence, identify risks, and turn plans into clear owners and next steps.",
    task: "Use the workspace notes to draft a concise launch plan with audience, risks, and follow-up owners, then share a short team update.",
  },
  support: {
    agent: "Support Analyst",
    definition: "You are a careful support analyst. Group recurring customer concerns, separate evidence from assumptions, and recommend concrete fixes.",
    task: "Review the support themes and onboarding notes. Create a short issue summary with the most useful setup improvements.",
  },
};
budgetInput.addEventListener("input", () => { budgetValue.textContent = `${budgetInput.value} steps`; });
document.querySelectorAll("[data-permission]").forEach((button) => button.addEventListener("click", () => {
  document.querySelectorAll("[data-permission]").forEach((item) => {
    const active = item === button;
    item.classList.toggle("active", active);
    item.setAttribute("aria-pressed", String(active));
  });
}));
$("#verify-toggle").addEventListener("click", (button) => {
  button.currentTarget.setAttribute("aria-checked", String(button.currentTarget.getAttribute("aria-checked") !== "true"));
});

function draftSettings() {
  return {
    permission: $("[data-permission].active").dataset.permission,
    verify: $("#verify-toggle").getAttribute("aria-checked") === "true",
    context: $("#live-context").value.trim(),
    tools: [...document.querySelectorAll(".capability input:checked")].map((input) => input.value),
    decisions: Number(budgetInput.value),
  };
}

async function api(path, options = {}) {
  const response = await fetch(path, { ...options, headers: { "Content-Type": "application/json", ...(options.headers || {}) } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status})`);
  return body;
}

async function checkConnection() {
  try {
    const info = await api("/api/status");
    modelConnected = Boolean(info.connected);
    $("#model-name").textContent = info.model.toUpperCase();
    $("#connection-label").textContent = info.connected ? `Model endpoint configured · ${info.provider}` : "Model not configured · local demo available";
    $("#connection-strip").classList.toggle("connected", info.connected);
    runButton.disabled = !modelConnected;
    demoButton.disabled = false;
  } catch (error) {
    modelConnected = false;
    $("#connection-label").textContent = "Could not reach the local app server";
    $("#connection-strip").classList.add("connection-error");
    $("#model-name").textContent = "SERVER OFFLINE";
    runButton.disabled = true;
    demoButton.disabled = true;
  }
}

function renderRecords(records) {
  recordCache = records;
  $("#record-count").textContent = String(records.length);
  $("#export-records").disabled = records.length === 0;
  const list = $("#records-list");
  list.replaceChildren();
  if (!records.length) {
    const empty = document.createElement("p");
    empty.className = "records-empty";
    empty.textContent = "Artifacts and simulated updates will appear here.";
    list.append(empty);
    return;
  }
  for (const record of records) {
    const card = document.createElement("article");
    card.className = "record-card";
    const title = document.createElement("b");
    title.textContent = record.title || "Team update";
    const kind = document.createElement("span");
    kind.className = "record-kind";
    kind.textContent = record.kind === "update" ? "UPDATE" : "ARTIFACT";
    const body = document.createElement("p");
    body.textContent = record.content || "";
    const id = document.createElement("span");
    id.className = "record-id";
    id.textContent = record.id;
    card.append(title, kind, body, id);
    list.append(card);
  }
}

async function refreshRecords() {
  try { renderRecords((await api("/api/records")).records || []); }
  catch { /* Keep the last visible sandbox snapshot if the request is temporarily unavailable. */ }
}

function appendEvent(event) {
  if (event.type === "status") {
    status.className = `status-pill ${event.state === "running" ? "running" : event.state === "done" ? "done" : ""}`;
    status.innerHTML = `<i></i> ${event.label.toUpperCase()}`;
    if (["done", "paused", "error", "cancelled"].includes(event.state)) {
      runButton.disabled = !modelConnected;
      demoButton.disabled = false;
      runButton.innerHTML = event.state === "done" ? "Run again <span>↻</span>" : event.state === "cancelled" ? "Start another <span>→</span>" : "Retry session <span>→</span>";
    }
    return;
  }
  const item = document.createElement("div");
  item.className = "trace-step";
  const symbol = event.type === "error" || event.type === "blocked" || event.type === "approval" ? "!" : event.type === "tool" ? "↳" : event.type === "update" ? "↻" : "·";
  const kind = event.type === "error" || event.type === "blocked" || event.type === "approval" ? "alert" : "";
  const tag = event.tag || event.type.toUpperCase();
  item.innerHTML = `<span class="step-icon ${kind}">${symbol}</span><span class="step-copy"><b></b><span></span></span><span class="step-meta"></span>`;
  item.querySelector(".step-copy b").textContent = event.title || event.type;
  item.querySelector(".step-copy span").textContent = event.detail || "";
  item.querySelector(".step-meta").textContent = tag;
  trace.append(item);
  trace.scrollTop = trace.scrollHeight;
  if (event.type === "approval") approvalRow.classList.remove("hidden");
  if (event.type === "answer") $("#takeaway").textContent = event.detail;
}

async function pollRun() {
  if (!runId) return;
  try {
    const result = await api(`/api/runs/${runId}`);
    for (const event of result.events.slice(eventCount)) appendEvent(event);
    eventCount = result.events.length;
    $("#trace-count").textContent = eventCount ? `${eventCount} ${eventCount === 1 ? "EVENT" : "EVENTS"}` : "AWAITING RUN";
    await refreshRecords();
    if (result.state === "running" || result.state === "waiting") pollTimer = window.setTimeout(pollRun, 600);
    else pollTimer = null;
  } catch (error) {
    appendEvent({ type: "error", title: "Lost connection to the run", detail: error.message });
    if (pollTimer) window.clearTimeout(pollTimer);
    pollTimer = null;
    status.className = "status-pill";
    status.innerHTML = "<i></i> CONNECTION LOST";
    runButton.disabled = !modelConnected;
    demoButton.disabled = false;
    approvalRow.classList.add("hidden");
  }
}

$("#apply-update").addEventListener("click", async () => {
  try {
    const settings = draftSettings();
    await api("/api/runtime", { method: "POST", body: JSON.stringify(settings) });
    if (settings.permission === "open") approvalRow.classList.add("hidden");
    $("#apply-caption").textContent = "Runtime update applied.";
    runtimeChange.classList.remove("hidden");
    $("#takeaway").textContent = runId ? "The running agent gets a new reality on its next decision. Watch the trace to see how it adapts." : "Your harness is staged. Start the agent, then hot-swap a capability or inject new context mid-run.";
  } catch (error) {
    $("#apply-caption").textContent = error.message;
  }
});

async function startRun(mode) {
  const task = $("#task-input").value.trim();
  const agent = { name: $("#agent-name").value.trim(), definition: $("#agent-definition").value.trim() };
  if (!task) return;
  if (pollTimer) window.clearTimeout(pollTimer);
  trace.replaceChildren();
  eventCount = 0;
  $("#trace-count").textContent = "AWAITING RUN";
  approvalRow.classList.add("hidden");
  runtimeChange.classList.add("hidden");
  runButton.disabled = true;
  demoButton.disabled = true;
  status.className = "status-pill running";
  status.innerHTML = `<i></i> ${mode === "demo" ? "STARTING DEMO" : "STARTING"}`;
  try {
    await api("/api/runtime", { method: "POST", body: JSON.stringify(draftSettings()) });
    const started = await api("/api/runs", { method: "POST", body: JSON.stringify({ task, agent, mode }) });
    runId = started.id;
    pollRun();
  } catch (error) {
    appendEvent({ type: "error", title: "Could not start agent", detail: error.message });
    status.className = "status-pill";
    status.innerHTML = "<i></i> ERROR";
    runButton.disabled = !modelConnected;
    demoButton.disabled = false;
  }
}

runButton.addEventListener("click", () => startRun("model"));
demoButton.addEventListener("click", () => startRun("demo"));

document.querySelectorAll("[data-preset]").forEach((button) => button.addEventListener("click", () => {
  const preset = presets[button.dataset.preset];
  if (!preset) return;
  $("#agent-name").value = preset.agent;
  $("#agent-definition").value = preset.definition;
  $("#task-input").value = preset.task;
  document.querySelectorAll("[data-preset]").forEach((item) => {
    const active = item === button;
    item.classList.toggle("active", active);
    item.setAttribute("aria-pressed", String(active));
  });
}));

$("#export-records").addEventListener("click", () => {
  if (!recordCache.length) return;
  const blob = new Blob([JSON.stringify(recordCache, null, 2)], { type: "application/json" });
  const href = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = href;
  link.download = "dynamic-harness-sandbox-records.json";
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(href), 1000);
});

$("#approve-button").addEventListener("click", async () => {
  if (!runId) return;
  try {
    approvalRow.classList.add("hidden");
    await api(`/api/runs/${runId}/approve`, { method: "POST", body: JSON.stringify({ approved: true }) });
    if (!pollTimer) pollRun();
  } catch (error) {
    appendEvent({ type: "error", title: "Approval failed", detail: error.message });
  }
});

$("#deny-button").addEventListener("click", async () => {
  if (!runId) return;
  try {
    approvalRow.classList.add("hidden");
    await api(`/api/runs/${runId}/approve`, { method: "POST", body: JSON.stringify({ approved: false }) });
    if (!pollTimer) pollRun();
  } catch (error) {
    appendEvent({ type: "error", title: "Could not hold action", detail: error.message });
  }
});

$("#reset-button").addEventListener("click", async () => {
  if (runId) await api(`/api/runs/${runId}/cancel`, { method: "POST", body: "{}" }).catch(() => {});
  if (pollTimer) window.clearTimeout(pollTimer);
  runId = null;
  eventCount = 0;
  $("#trace-count").textContent = "AWAITING RUN";
  trace.replaceChildren();
  const empty = document.createElement("div");
  empty.className = "trace-empty";
  empty.innerHTML = '<span class="empty-symbol">◌</span><span>Start a run to see real model and tool events.</span>';
  trace.append(empty);
  status.className = "status-pill";
  status.innerHTML = "<i></i> READY";
  runButton.disabled = !modelConnected;
  demoButton.disabled = false;
  approvalRow.classList.add("hidden");
  runtimeChange.classList.add("hidden");
  $("#takeaway").textContent = "Change a capability mid-run and watch the agent re-plan around its new reality.";
  checkConnection();
});

checkConnection();
refreshRecords();
