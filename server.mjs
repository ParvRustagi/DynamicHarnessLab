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
let runtime = { cap: 1000, permission: "open", verify: true, context: "" };
let activeRun = null;
const bookings = new Map();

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

function modelTools() {
  return [
    { type: "function", function: { name: "search_flights", description: "Search the teaching flight catalog. This does not access live airline data.", parameters: { type: "object", properties: { destination: { type: "string", description: "Destination city" }, date: { type: "string", description: "Travel date, if known" } }, required: ["destination"], additionalProperties: false } } },
    { type: "function", function: { name: "book_flight", description: "Book a flight from the sandbox catalog. The harness enforces its current purchase limit and approval policy.", parameters: { type: "object", properties: { flight_id: { type: "string" } }, required: ["flight_id"], additionalProperties: false } } },
    { type: "function", function: { name: "check_booking", description: "Verify whether a sandbox booking exists and inspect its details.", parameters: { type: "object", properties: { booking_id: { type: "string" } }, required: ["booking_id"], additionalProperties: false } } },
  ];
}

async function callModel(run) {
  if (!API_KEY) throw new Error("No model API key is configured. Add API_KEY to .env or set OPENAI_API_KEY.");
  run.abortController = new AbortController();
  const latestContext = run.settings.context ? `\n\nLATEST RUNTIME CONTEXT UPDATE:\n${run.settings.context}` : "";
  const system = `You are a careful travel planning agent in a local teaching sandbox. The tools access only an in-memory sample catalog and booking ledger; they do not contact airlines or spend money. Use the tools when useful, obey the current harness, explain constraints honestly, and verify the booking when asked. Current purchase limit: $${run.settings.cap}. External action policy: ${run.settings.permission}. Verification after action: ${run.settings.verify ? "enabled" : "disabled"}.${latestContext}\nIf booking is blocked or needs approval, adapt or explain the next step. Never claim a booking succeeded unless the tool confirms it.`;
  const response = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({ model: MODEL, messages: [{ role: "system", content: system }, ...run.messages], tools: modelTools(), tool_choice: "auto", ...(BASE_URL === "https://api.openai.com/v1" ? { reasoning_effort: "none" } : {}) }),
    signal: AbortSignal.any([run.abortController.signal, AbortSignal.timeout(90000)]),
  });
  run.abortController = null;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message || `Model request failed (${response.status}).`);
  const message = data.choices?.[0]?.message;
  if (!message) throw new Error("The model response did not contain a message.");
  return message;
}

function catalog() {
  return [
    { id: "SEA-420", destination: "Seattle", depart: "08:15", arrive: "10:40", price: 420, airline: "Northstar Air" },
    { id: "SEA-680", destination: "Seattle", depart: "09:30", arrive: "11:05", price: 680, airline: "Cascade Airways" },
    { id: "SEA-940", destination: "Seattle", depart: "11:00", arrive: "12:20", price: 940, airline: "Summit Air" },
  ];
}

async function approveBooking(run, args) {
  while (run.settings.permission === "approval") {
    emit(run, { type: "approval", title: "Approval required", detail: `Agent requested a sandbox booking for ${args.flight_id}.` });
    status(run, "waiting", "WAITING FOR APPROVAL");
    const approved = await new Promise((resolve) => { run.approvalResolver = resolve; });
    run.approvalResolver = null;
    if (!approved || run.cancelled) {
      if (!run.cancelled) emit(run, { type: "blocked", title: "Booking denied", detail: "Human approval was declined by the harness operator.", tag: "DENIED" });
      return { ok: false, approvalGranted: false };
    }
    status(run, "running", "RUNNING");
    if (run.settings.permission === "approval") return { ok: true, approvalGranted: true };
  }
  return { ok: !run.cancelled, approvalGranted: false };
}

async function executeTool(run, name, args) {
  if (name === "search_flights") {
    const flights = catalog().filter((flight) => flight.destination.toLowerCase().includes(String(args.destination || "").toLowerCase()));
    return { flights };
  }
  if (name === "book_flight") {
    const flight = catalog().find((item) => item.id === args.flight_id);
    if (!flight) return { ok: false, reason: "No such flight in the sandbox catalog." };
    if (flight.price > run.settings.cap) {
      emit(run, { type: "blocked", title: "Harness blocked the booking", detail: `${flight.id} costs $${flight.price}, above the current $${run.settings.cap} purchase limit.`, tag: "POLICY" });
      return { ok: false, blocked: true, reason: "Current runtime purchase limit exceeded.", limit: run.settings.cap, price: flight.price };
    }
    let authorization = await approveBooking(run, args);
    if (!authorization.ok) return { ok: false, blocked: true, reason: "Booking was not approved." };
    if (run.cancelled) return { ok: false, blocked: true, reason: "Run cancelled." };
    if (run.settings.permission === "approval" && !authorization.approvalGranted) {
      authorization = await approveBooking(run, args);
      if (!authorization.ok || !authorization.approvalGranted) return { ok: false, blocked: true, reason: "Booking was not approved." };
    }
    if (flight.price > run.settings.cap) {
      emit(run, { type: "blocked", title: "Updated limit blocked the booking", detail: `${flight.id} is over the current $${run.settings.cap} cap.`, tag: "LIVE POLICY" });
      return { ok: false, blocked: true, reason: "The purchase limit changed while approval was pending.", limit: run.settings.cap, price: flight.price };
    }
    const booking = { id: `BOOK-${randomUUID().slice(0, 8).toUpperCase()}`, flight, createdAt: new Date().toISOString() };
    bookings.set(booking.id, booking);
    emit(run, { type: "tool", title: "Sandbox booking created", detail: `${flight.airline} · ${flight.id} · $${flight.price}. No external purchase was made.`, tag: "ACTION" });
    if (run.settings.verify) {
      const verified = bookings.has(booking.id);
      emit(run, { type: "tool", title: "Harness verification", detail: verified ? `Booking ${booking.id} is present in the sandbox ledger.` : "Booking could not be found in the sandbox ledger.", tag: "CHECK" });
      return { ok: verified, booking_id: booking.id, flight, verified };
    }
    return { ok: true, booking_id: booking.id, flight, verified: false };
  }
  if (name === "check_booking") return { booking: bookings.get(args.booking_id) || null };
  return { error: "Unknown tool." };
}

async function runAgent(run) {
  try {
    status(run, "running", "RUNNING");
    run.messages = [{ role: "user", content: run.task }];
    for (let turn = 0; turn < 10; turn++) {
      if (run.cancelled) break;
      emit(run, { type: "thinking", title: `Model decision ${turn + 1}`, detail: run.settings.context ? "Current task plus latest runtime context sent to model." : "Current task and harness policy sent to model.", tag: "MODEL" });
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
      emit(run, { type: "answer", title: "Agent stopped", detail: "The run reached its 10-decision limit. Review the trace and start another run if needed.", tag: "LIMIT" });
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
    if (req.method === "POST" && url.pathname === "/api/runtime") {
      const body = await readJson(req);
      const cap = Number(body.cap);
      if (!Number.isFinite(cap) || cap < 0 || cap > 100000) return send(res, 400, { error: "Purchase limit must be from $0 to $100,000." });
      if (!["open", "approval"].includes(body.permission)) return send(res, 400, { error: "Unknown external action policy." });
      runtime = { cap, permission: body.permission, verify: Boolean(body.verify), context: String(body.context || "").slice(0, 4000) };
      if (activeRun && ["running", "waiting"].includes(activeRun.state)) {
        activeRun.settings = { ...runtime };
        emit(activeRun, { type: "update", title: "Runtime controls updated", detail: "The next model or tool decision uses the new settings.", tag: "LIVE UPDATE" });
        if (activeRun.state === "waiting" && runtime.permission === "open" && activeRun.approvalResolver) activeRun.approvalResolver(true);
      }
      return send(res, 200, runtime);
    }
    if (req.method === "POST" && url.pathname === "/api/runs") {
      if (!API_KEY) return send(res, 503, { error: "Model connection is not configured. Open README.md for setup." });
      if (activeRun && ["running", "waiting"].includes(activeRun.state)) return send(res, 409, { error: "A run is already active. Reset or finish it first." });
      const body = await readJson(req);
      const task = String(body.task || "").trim();
      if (!task || task.length > 6000) return send(res, 400, { error: "Enter a task of 1 to 6,000 characters." });
      const run = { id: randomUUID(), task, state: "starting", events: [], messages: [], settings: { ...runtime }, cancelled: false, approvalResolver: null, abortController: null };
      activeRun = run;
      void runAgent(run);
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
      if (!run || run.state !== "waiting" || !run.approvalResolver) return send(res, 409, { error: "No booking is waiting for approval." });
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
