import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
loadEnv(path.join(ROOT, ".env"));
const PORT = Number(process.env.PORT || 4173);
const HOST = "127.0.0.1";
const MODEL = process.env.MODEL || "gpt-6-luna";
const BASE_URL = (process.env.BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
const API_KEY = process.env.API_KEY || process.env.OPENAI_API_KEY || "";
const AVAILABLE_TOOLS = ["search_workspace", "create_artifact", "send_update"];
let runtime = { permission: "open", verify: true, context: "", tools: [...AVAILABLE_TOOLS], decisions: 8 };
let activeRun = null;
const artifacts = new Map();
const updates = [];

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || process.env[match[1]]) continue;
    let value = match[2];
    if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    process.env[match[1]] = value;
  }
}

function send(res, code, body) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1024 * 1024) throw new Error("Request is too large.");
  }
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw new Error("Request body must be valid JSON."); }
}

function emit(run, event) {
  run.events.push({ at: new Date().toISOString(), ...event });
}

function status(run, state, label) {
  run.state = state;
  emit(run, { type: "status", state, label });
}

function modelTools(run) {
  const tools = {
    search_workspace: { type: "function", function: { name: "search_workspace", description: "Search the sample team workspace for useful notes. This is a local teaching dataset.", parameters: { type: "object", properties: { query: { type: "string", description: "Words or topic to search for" } }, required: ["query"], additionalProperties: false } } },
    create_artifact: { type: "function", function: { name: "create_artifact", description: "Create a draft deliverable in the local sandbox, such as a brief, plan, or checklist.", parameters: { type: "object", properties: { title: { type: "string" }, content: { type: "string" } }, required: ["title", "content"], additionalProperties: false } } },
    send_update: { type: "function", function: { name: "send_update", description: "Send a simulated team update to the local sandbox activity feed. Nothing is sent externally.", parameters: { type: "object", properties: { message: { type: "string" } }, required: ["message"], additionalProperties: false } } },
  };
  return run.settings.tools.filter((name) => tools[name]).map((name) => tools[name]);
}

async function callModel(run) {
  if (!API_KEY) throw new Error("No model API key is configured. Add API_KEY to .env or set OPENAI_API_KEY.");
  run.abortController = new AbortController();
  const latestContext = run.settings.context ? `\n\nLATEST LIVE HARNESS UPDATE:\n${run.settings.context}` : "";
  const available = run.settings.tools.length ? run.settings.tools.join(", ") : "no tools";
  const system = `You are ${run.agent.name}. Agent definition: ${run.agent.definition}\n\nYou work inside a local agent workbench. Tools can only search sample workspace notes and create simulated sandbox records; they never contact external services. Follow your definition and task, use only currently available capabilities (${available}), and explain honestly when the harness limits an action. External action policy: ${run.settings.permission}. Verification after action: ${run.settings.verify ? "enabled" : "disabled"}.${latestContext}\nA live harness update overrides earlier context when they conflict. Re-evaluate your plan after every update. Never claim an action succeeded unless the tool confirms it.`;
  const response = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({ model: MODEL, messages: [{ role: "system", content: system }, ...run.messages], ...(run.settings.tools.length ? { tools: modelTools(run), tool_choice: "auto" } : {}), ...(BASE_URL === "https://api.openai.com/v1" ? { reasoning_effort: "none" } : {}) }),
    signal: AbortSignal.any([run.abortController.signal, AbortSignal.timeout(90000)]),
  });
  run.abortController = null;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message || `Model request failed (${response.status}).`);
  const message = data.choices?.[0]?.message;
  if (!message) throw new Error("The model response did not contain a message.");
  return message;
}

function workspaceNotes() {
  return [
    { title: "Onboarding pulse", text: "New users understand the product quickly, but 38% stop before inviting a teammate. Several asked for a sample project they can explore first." },
    { title: "Launch room notes", text: "The next release is planned for Friday. The team wants a short launch brief with audience, risks, and a clear owner for each follow-up." },
    { title: "Support themes", text: "Recent support requests mention unclear setup steps and uncertainty about what happens after connecting a workspace." },
  ];
}

async function approveAction(run, name, args) {
  while (run.settings.permission === "approval") {
    const action = name === "send_update" ? "team update" : `draft “${args.title || "untitled"}”`;
    emit(run, { type: "approval", title: "Harness approval gate", detail: `Agent requested to create a ${action} in the sandbox.` });
    status(run, "waiting", "WAITING FOR APPROVAL");
    const approved = await new Promise((resolve) => { run.approvalResolver = resolve; });
    run.approvalResolver = null;
    if (!approved || run.cancelled) {
      if (!run.cancelled) emit(run, { type: "blocked", title: "Action held by harness", detail: "Human approval was declined. The agent can adapt its plan on the next decision.", tag: "DENIED" });
      return { ok: false, approvalGranted: false };
    }
    status(run, "running", "RUNNING");
    if (run.settings.permission === "approval") return { ok: true, approvalGranted: true };
  }
  return { ok: !run.cancelled, approvalGranted: false };
}

async function executeTool(run, name, args) {
  if (!run.settings.tools.includes(name)) {
    emit(run, { type: "blocked", title: "Capability removed by harness", detail: `${name} is no longer available. The agent will need to re-plan with its current capabilities.`, tag: "LIVE POLICY" });
    return { ok: false, blocked: true, reason: "This capability is no longer available in the current harness." };
  }
  if (name === "search_workspace") {
    const query = String(args.query || "").toLowerCase();
    const terms = query.split(/\W+/).filter((term) => term.length > 2);
    const results = workspaceNotes().map((note) => ({ ...note, score: terms.filter((term) => `${note.title} ${note.text}`.toLowerCase().includes(term)).length })).filter((note) => note.score > 0).sort((a, b) => b.score - a.score).slice(0, 3).map(({ title, text }) => ({ title, text }));
    return { results };
  }
  if (name === "create_artifact" || name === "send_update") {
    let authorization = await approveAction(run, name, args);
    if (!authorization.ok || run.cancelled) return { ok: false, blocked: true, reason: "Action was not approved." };
    const record = name === "send_update"
      ? { id: `NOTE-${randomUUID().slice(0, 8).toUpperCase()}`, message: String(args.message || "").slice(0, 4000), createdAt: new Date().toISOString() }
      : { id: `ART-${randomUUID().slice(0, 8).toUpperCase()}`, title: String(args.title || "Untitled artifact").slice(0, 120), content: String(args.content || "").slice(0, 12000), createdAt: new Date().toISOString() };
    if (name === "send_update") updates.push(record); else artifacts.set(record.id, record);
    emit(run, { type: "tool", title: name === "send_update" ? "Sandbox team update created" : "Sandbox artifact created", detail: `${record.id} · ${name === "send_update" ? record.message : record.title}. No external action was made.`, tag: "ACTION" });
    const verified = !run.settings.verify || (name === "send_update" ? updates.includes(record) : artifacts.has(record.id));
    if (run.settings.verify) emit(run, { type: "tool", title: "Harness verification", detail: verified ? `${record.id} is present in the sandbox.` : "The sandbox record could not be found.", tag: "CHECK" });
    return { ok: verified, record, verified };
  }
  return { error: "Unknown tool." };
}

async function runAgent(run) {
  try {
    status(run, "running", "RUNNING");
    run.messages = [{ role: "user", content: run.task }];
    for (let turn = 0; turn < run.settings.decisions; turn++) {
      if (run.cancelled) break;
      emit(run, { type: "thinking", title: `${run.agent.name} · decision ${turn + 1}`, detail: "Current agent definition, live capabilities, and harness policy sent to model.", tag: "MODEL" });
      const message = await callModel(run);
      run.messages.push(message);
      if (!message.tool_calls?.length) {
        const answer = message.content || "The model finished without a text response.";
        emit(run, { type: "answer", title: "Agent response", detail: answer, tag: "DONE" });
        status(run, "done", "DONE");
        return;
      }
      for (const call of message.tool_calls) {
        let args;
        try { args = JSON.parse(call.function.arguments || "{}"); }
        catch { args = {}; }
        emit(run, { type: "tool", title: `Tool call: ${call.function.name}`, detail: JSON.stringify(args), tag: "TOOL" });
        const result = await executeTool(run, call.function.name, args);
        run.messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
        if (run.cancelled) break;
      }
      if (run.cancelled) break;
    }
    if (run.cancelled) status(run, "cancelled", "CANCELLED");
    else {
      emit(run, { type: "answer", title: "Decision budget reached", detail: `The run reached its ${run.settings.decisions}-decision budget. Review the trace and update the harness or start another run.`, tag: "LIMIT" });
      status(run, "done", "STEP LIMIT");
    }
  } catch (error) {
    if (run.cancelled) status(run, "cancelled", "CANCELLED");
    else {
      emit(run, { type: "error", title: "Agent error", detail: error.message, tag: "ERROR" });
      status(run, "error", "ERROR");
    }
  }
}

async function runDemoAgent(run) {
  try {
    status(run, "running", "LOCAL DEMO");
    emit(run, { type: "thinking", title: `${run.agent.name} · local demo`, detail: "A scripted local run is using the same harness controls and sandbox tools. No model request is made.", tag: "DEMO" });
    const plan = [
      { name: "search_workspace", args: { query: "onboarding launch support" }, title: "Search sample workspace" },
      { name: "create_artifact", args: { title: "Demo brief", content: "" }, title: "Create a sandbox brief" },
      { name: "send_update", args: { message: "" }, title: "Create a simulated team update" },
    ];
    let notes = [];
    let completed = 0;
    let created = [];
    for (const step of plan) {
      if (run.cancelled) break;
      if (completed > 0) await new Promise((resolve) => setTimeout(resolve, 1400));
      if (run.cancelled) break;
      if (completed >= run.settings.decisions) {
        emit(run, { type: "blocked", title: "Demo decision budget reached", detail: `The local demo stopped at its ${run.settings.decisions}-decision budget.`, tag: "BUDGET" });
        break;
      }
      if (!run.settings.tools.includes(step.name)) {
        emit(run, { type: "thinking", title: "Demo adapted to the harness", detail: `Skipped ${step.name} because that capability is currently unavailable.`, tag: "REPLAN" });
        continue;
      }
      const args = { ...step.args };
      if (step.name === "create_artifact") {
        const evidence = notes.map((note) => `• ${note.title}: ${note.text}`).join("\n") || "No workspace notes were available in this run.";
        args.title = run.task.toLowerCase().includes("launch") ? "Launch plan" : run.task.toLowerCase().includes("support") ? "Support themes" : "Product opportunity brief";
        args.content = `${run.agent.name} · local demo\n\nMission: ${run.task}\n\nEvidence from the sample workspace:\n${evidence}\n\nRecommended next step: validate the strongest signal with users, assign an owner, and review the result after the next release.\n\nLive context: ${run.settings.context || "No live context supplied."}`;
      }
      if (step.name === "send_update") {
        args.message = `Local demo completed a first pass on “${run.task.slice(0, 140)}”. A sandbox brief is available for review; no external message was sent.`;
      }
      emit(run, { type: "thinking", title: `${run.agent.name} · decision ${completed + 1}`, detail: "The demo is checking current capabilities and action policy before the next step.", tag: "DEMO" });
      emit(run, { type: "tool", title: `Tool call: ${step.name}`, detail: JSON.stringify(args), tag: "TOOL" });
      const result = await executeTool(run, step.name, args);
      completed += 1;
      if (step.name === "search_workspace") notes = result.results || [];
      if (result.record) created.push(result.record.id);
    }
    if (run.cancelled) {
      status(run, "cancelled", "CANCELLED");
      return;
    }
    const outcome = created.length ? `Created ${created.length} sandbox record${created.length === 1 ? "" : "s"}: ${created.join(", ")}.` : "No sandbox records were created with the current capabilities.";
    emit(run, { type: "answer", title: "Local demo finished", detail: `${outcome} Review the sandbox outputs, change a harness control, and run the demo again to compare.`, tag: "DEMO DONE" });
    status(run, "done", "DEMO COMPLETE");
  } catch (error) {
    if (run.cancelled) status(run, "cancelled", "CANCELLED");
    else {
      emit(run, { type: "error", title: "Local demo error", detail: error.message, tag: "ERROR" });
      status(run, "error", "ERROR");
    }
  }
}

function serveStatic(req, res, pathname) {
  const requested = pathname === "/" ? "/index.html" : decodeURIComponent(pathname);
  if (requested.split("/").some((part) => part.startsWith("."))) return send(res, 404, { error: "Not found" });
  const file = path.resolve(ROOT, `.${requested}`);
  if (!file.startsWith(`${ROOT}${path.sep}`) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, { error: "Not found" });
  const types = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml", ".md": "text/plain; charset=utf-8" };
  res.writeHead(200, { "Content-Type": types[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  try {
    if (req.method === "GET" && url.pathname === "/api/status") {
      return send(res, 200, { connected: Boolean(API_KEY), provider: BASE_URL.includes("localhost") || BASE_URL.includes("127.0.0.1") ? "OpenAI-compatible local model" : "OpenAI-compatible API", model: MODEL });
    }
    if (req.method === "GET" && url.pathname === "/api/records") {
      const records = [
        ...[...artifacts.values()].map((record) => ({ kind: "artifact", ...record })),
        ...updates.map((record) => ({ kind: "update", title: "Simulated team update", content: record.message, ...record })),
      ].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return send(res, 200, { records });
    }
    if (req.method === "POST" && url.pathname === "/api/runtime") {
      const body = await readJson(req);
      if (!["open", "approval"].includes(body.permission)) return send(res, 400, { error: "Unknown external action policy." });
      const tools = Array.isArray(body.tools) ? [...new Set(body.tools.map(String))].filter((name) => AVAILABLE_TOOLS.includes(name)) : runtime.tools;
      const decisions = Number(body.decisions);
      if (!Number.isInteger(decisions) || decisions < 2 || decisions > 12) return send(res, 400, { error: "Decision budget must be from 2 to 12." });
      runtime = { permission: body.permission, verify: Boolean(body.verify), context: String(body.context || "").slice(0, 4000), tools, decisions };
      if (activeRun && ["running", "waiting"].includes(activeRun.state)) {
        activeRun.settings = { ...runtime };
        emit(activeRun, { type: "update", title: "Harness hot-swapped", detail: `Next decision: ${tools.length} capabilities · ${body.permission === "approval" ? "approval gate on" : "open actions"} · ${decisions} decision budget.`, tag: "LIVE UPDATE" });
        if (activeRun.state === "waiting" && runtime.permission === "open" && activeRun.approvalResolver) activeRun.approvalResolver(true);
      }
      return send(res, 200, runtime);
    }
    if (req.method === "POST" && url.pathname === "/api/runs") {
      if (activeRun && ["running", "waiting"].includes(activeRun.state)) return send(res, 409, { error: "A run is already active. Reset or finish it first." });
      const body = await readJson(req);
      const mode = body.mode === "demo" ? "demo" : body.mode === "model" || body.mode === undefined ? "model" : "";
      if (!mode) return send(res, 400, { error: "Run mode must be model or demo." });
      if (mode === "model" && !API_KEY) return send(res, 503, { error: "Model connection is not configured. Try the local demo or open README.md for setup." });
      const task = String(body.task || "").trim();
      if (!task || task.length > 6000) return send(res, 400, { error: "Enter a task of 1 to 6,000 characters." });
      const agentName = String(body.agent?.name || "Field Agent").trim().slice(0, 80) || "Field Agent";
      const definition = String(body.agent?.definition || "Turn the task into a useful outcome. Be curious, concise, and clear about your reasoning.").trim().slice(0, 4000);
      if (!definition) return send(res, 400, { error: "Add an agent definition before starting." });
      const run = { id: randomUUID(), task, agent: { name: agentName, definition }, mode, state: "starting", events: [], messages: [], settings: { ...runtime }, cancelled: false, approvalResolver: null, abortController: null };
      activeRun = run;
      void (mode === "demo" ? runDemoAgent(run) : runAgent(run));
      return send(res, 202, { id: run.id });
    }
    const runRoute = url.pathname.match(/^\/api\/runs\/([\w-]+)(?:\/(approve|cancel))?$/);
    if (req.method === "GET" && runRoute) {
      const run = activeRun?.id === runRoute[1] ? activeRun : null;
      if (!run) return send(res, 404, { error: "Run not found." });
      return send(res, 200, { id: run.id, state: run.state, events: run.events });
    }
    if (req.method === "POST" && runRoute?.[2] === "approve") {
      const run = activeRun?.id === runRoute[1] ? activeRun : null;
      if (!run || run.state !== "waiting" || !run.approvalResolver) return send(res, 409, { error: "No sandbox action is waiting for approval." });
      const body = await readJson(req);
      run.approvalResolver(body.approved !== false);
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && runRoute?.[2] === "cancel") {
      const run = activeRun?.id === runRoute[1] ? activeRun : null;
      if (!run) return send(res, 404, { error: "Run not found." });
      run.cancelled = true;
      if (run.abortController) run.abortController.abort();
      if (run.approvalResolver) run.approvalResolver(false);
      if (["running", "waiting"].includes(run.state)) status(run, "cancelled", "CANCELLED");
      return send(res, 200, { ok: true });
    }
    if (req.method === "GET") return serveStatic(req, res, url.pathname);
    return send(res, 404, { error: "Not found" });
  } catch (error) {
    return send(res, 500, { error: error.message || "Internal server error." });
  }
});

server.listen(PORT, HOST, () => console.log(`Dynamic Harness Lab running at http://${HOST}:${PORT}`));
