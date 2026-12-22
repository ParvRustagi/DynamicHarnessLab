const $ = (selector) => document.querySelector(selector);
const capInput = $("#spend-cap");
const capValue = $("#cap-value");
const trace = $("#trace");
const status = $("#run-status");
const runButton = $("#run-button");
const runtimeChange = $("#runtime-change");
const approvalRow = $("#approval-row");
let runId = null;
let pollTimer = null;
let eventCount = 0;
let applied = { cap: 1000, permission: "open", verify: true, context: "" };

capInput.addEventListener("input", () => { capValue.textContent = `$${Number(capInput.value).toLocaleString()}`; });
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
    cap: Number(capInput.value),
    permission: $("[data-permission].active").dataset.permission,
    verify: $("#verify-toggle").getAttribute("aria-checked") === "true",
    context: $("#live-context").value.trim(),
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
    $("#model-name").textContent = info.model.toUpperCase();
    $("#connection-label").textContent = info.connected ? `Model endpoint configured · ${info.provider}` : "Model not configured · open Setup";
    $("#connection-strip").classList.toggle("connected", info.connected);
    runButton.disabled = !info.connected;
  } catch (error) {
    $("#connection-label").textContent = "Could not reach the local app server";
    $("#connection-strip").classList.add("connection-error");
    $("#model-name").textContent = "SERVER OFFLINE";
    runButton.disabled = true;
  }
}

function appendEvent(event) {
  if (event.type === "status") {
    status.className = `status-pill ${event.state === "running" ? "running" : event.state === "done" ? "done" : ""}`;
    status.innerHTML = `<i></i> ${event.label.toUpperCase()}`;
    if (event.state === "done" || event.state === "paused" || event.state === "error") {
      runButton.disabled = false;
      runButton.innerHTML = event.state === "done" ? "Run again <span>↻</span>" : "Continue session <span>→</span>";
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
    if (result.state === "running" || result.state === "waiting") pollTimer = window.setTimeout(pollRun, 600);
    else pollTimer = null;
  } catch (error) {
    appendEvent({ type: "error", title: "Lost connection to the run", detail: error.message });
  }
}

$("#apply-update").addEventListener("click", async () => {
  try {
    applied = await api("/api/runtime", { method: "POST", body: JSON.stringify(draftSettings()) });
    $("#apply-caption").textContent = "Runtime update applied.";
    runtimeChange.classList.remove("hidden");
    $("#takeaway").textContent = runId ? "The running agent receives this update on its next model or tool decision." : "Settings are ready. Apply another update any time while a run is active.";
  } catch (error) {
    $("#apply-caption").textContent = error.message;
  }
});

runButton.addEventListener("click", async () => {
  const task = $("#task-input").value.trim();
  if (!task) return;
  if (pollTimer) window.clearTimeout(pollTimer);
  trace.replaceChildren();
  eventCount = 0;
  $("#trace-count").textContent = "AWAITING RUN";
  approvalRow.classList.add("hidden");
  runtimeChange.classList.add("hidden");
  runButton.disabled = true;
  status.className = "status-pill running";
  status.innerHTML = "<i></i> STARTING";
  try {
    const started = await api("/api/runs", { method: "POST", body: JSON.stringify({ task }) });
    runId = started.id;
    pollRun();
  } catch (error) {
    appendEvent({ type: "error", title: "Could not start agent", detail: error.message });
    status.className = "status-pill";
    status.innerHTML = "<i></i> ERROR";
    runButton.disabled = false;
  }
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
    appendEvent({ type: "error", title: "Could not deny booking", detail: error.message });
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
  approvalRow.classList.add("hidden");
  runtimeChange.classList.add("hidden");
  $("#takeaway").textContent = "The model stays the same. Runtime conditions shape the path it takes.";
  checkConnection();
});

checkConnection();
