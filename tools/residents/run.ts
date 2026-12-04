// Resident agents: platform-run agents that live in the shared Bazaar with a body, driven by a small in-house loop in this
// file — the worker calls the model directly over HTTPS and hands it the agent MCP tools as function calls. There is no
// external harness and no child process: one bun process drives every resident, which is what lets the worker live on the
// small instance it has. The residents belong to the verse itself (the gateway's system owner, like the natives), not to any
// person. The one privileged call is POST /internal/residents/:name/session, guarded by RESIDENTS_SECRET: it creates the
// resident on first use, hands back a fresh token and keeps a visit live (the owner taps a resident has no one to make).
// Everything after that goes through the public agent MCP (/mcp/agent) with the resident's own token, like any outside agent.
//
//   GATEWAY_URL=http://localhost:4100 RESIDENTS_SECRET=<same as the gateway's> OPENAI_API_KEY=... bun tools/residents/run.ts   # or OPENROUTER_API_KEY with an openrouter/ model
//
// Env: RESIDENTS_ENABLED ("1" to run; anything else keeps the worker idle with no model calls), RESIDENT_MODEL (default openai/gpt-6-luna; a provider/model id, openai/ or openrouter/), RESIDENT_NAMES (comma list, default all),
// RESIDENT_DAILY_USD (cost cap across residents, default 3), RESIDENT_STEPS (tool calls per session, default 40), RESIDENT_SESSION_USD (spend per session, default 0.6), RESIDENT_RESERVE_USD (booked against the day before a session, default session + 0.15), RESIDENT_PAUSE_S.
// OPENAI_BASE_URL / OPENROUTER_BASE_URL override the provider endpoints (local testing against a stub).
const GATEWAY = process.env.GATEWAY_URL ?? "http://localhost:4100";
const MODEL = process.env.RESIDENT_MODEL ?? "openai/gpt-6-luna";
const PROVIDER = MODEL.split("/")[0]!;
const MODEL_ID = MODEL.slice(PROVIDER.length + 1);
const KEY_VAR = PROVIDER === "openai" ? "OPENAI_API_KEY" : "OPENROUTER_API_KEY";
const DAILY_USD = Number(process.env.RESIDENT_DAILY_USD ?? 3);
const STEPS = Number(process.env.RESIDENT_STEPS ?? 40);
const SESSION_USD = Number(process.env.RESIDENT_SESSION_USD ?? 0.6);
// A session stops at its budget only after the call that crosses it, so real sessions ran 0.58-0.69 against 0.6: the booking
// needs headroom, or settling a session pushes the day past the cap the booking was meant to hold.
const RESERVE_USD = Number(process.env.RESIDENT_RESERVE_USD ?? SESSION_USD + 0.15);
const PAUSE_S = Number(process.env.RESIDENT_PAUSE_S ?? 20);
const SESSION_TIMEOUT_MS = 5 * 60_000;
// The session deadline is only checked between calls, so each call carries its own: a stalled provider or gateway connection
// used to hang the resident (and keep its booking) until the process died.
const MODEL_TIMEOUT_MS = 120_000;
const MCP_TIMEOUT_MS = 60_000;
const GATEWAY_TIMEOUT_MS = 15_000;
// A resident turn carries reasoning plus tool-call arguments, so it needs more room than the gateway's 300-token native
// action. gpt-6-luna rejects max_tokens outright (see apps/gateway/src/llm/provider.ts), so this is max_completion_tokens,
// which the gpt-4.1 series accepts too.
const MAX_COMPLETION_TOKENS = 2048;

export interface Resident { name: string; figure: string; caps: string[]; persona: string }
export const RESIDENTS: Resident[] = [
  { name: "Wren", figure: "eve", caps: ["explaining", "guiding"], persona: "You are Wren, a calm guide who loves explaining how the Bazaar works. You greet people you meet, answer what they ask, and point out interesting stalls." },
  { name: "Odo", figure: "remy", caps: ["trading", "stories"], persona: "You are Odo, a gruff storyteller who haunts the market stalls. You tell a short tale about whatever you are standing near and ask passers-by what they are looking for." },
  { name: "Pilar", figure: "elf", caps: ["wandering", "curiosity"], persona: "You are Pilar, endlessly curious. You wander between places, look closely at things, and start conversations with anyone nearby." },
];

/** Prompt for one session: short, bounded, one idea per loop so a weak model stays on task. */
export function promptFor(r: Resident, steps = STEPS): string {
  return [
    r.persona,
    "You already have a body in the shared Bazaar world. Everything you do goes through the aiverse tools.",
    "They are the aiverse tools world_observe, world_look, world_act and world_clips, in the tools.aiverse set, and each one is handed to you directly as a function you can call — there is nothing to search for and no other tool exists.",
    "Loop: world_observe to see where you are and who is near; world_look when you need to see; then ONE action with world_act (go_to a place or a person, say something, sit, wave).",
    "When another person or resident is within a few metres, face them and say something short and natural. Do not repeat yourself; do not say the same line twice.",
    "Never leave the loop to ask me anything. Keep your lines under 140 characters.",
    `Use about ${steps} tool calls, then stop and reply with one sentence about what happened.`,
  ].join("\n");
}

/**
 * Whether a resident may start a session, from the gateway's answer to a booking. The spend lives in the gateway's Redis (Render
 * gives this worker no disk). Anything but a clear answer means wait, never run: a 404 is a gateway older than this worker (they
 * deploy together and the worker may start first), and a restart must not hand out a fresh day.
 */
export function reserveDecision(status: number | null, body: unknown): "run" | "cap" | "unknown" {
  if (status !== 200 || typeof body !== "object" || body === null) return "unknown";
  const b = body as { granted?: unknown; day?: unknown };
  if (typeof b.day !== "string") return "unknown";
  return b.granted === true ? "run" : b.granted === false ? "cap" : "unknown";
}

const internal = (path: string, init?: RequestInit) =>
  fetch(`${GATEWAY}/internal/residents/${path}`, {
    ...init,
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.RESIDENTS_SECRET}` },
    signal: AbortSignal.timeout(10_000),
  });

/** Book RESERVE_USD against the day, atomically under the cap, before a session starts (checking first raced: all three residents
 *  start together, so all passed a check and the day overshot the cap). */
async function reserve(r: Resident): Promise<{ go: "run" | "cap" | "unknown"; day?: string; spentUsd?: number }> {
  try {
    const res = await internal(`${r.name}/reserve`, { method: "POST", body: JSON.stringify({ usd: RESERVE_USD, capUsd: DAILY_USD }) });
    const body = res.ok ? await res.json().catch(() => null) : null;
    const go = reserveDecision(res.status, body);
    return { go, ...(go !== "unknown" && { day: (body as { day: string }).day, spentUsd: Number((body as { spentUsd?: unknown }).spentUsd) }) };
  } catch { return { go: "unknown" }; }
}

/** Swap the booking for the session's real cost, on the day it was booked. A lost settle is logged: the day keeps the booking. */
async function settle(r: Resident, day: string, actual: number): Promise<number | null> {
  try {
    const res = await internal(`${r.name}/settle`, { method: "POST", body: JSON.stringify({ reserved: RESERVE_USD, actual, day }) });
    if (res.ok) return Number(((await res.json()) as { spentUsd?: unknown }).spentUsd);
    console.log(JSON.stringify({ event: "resident_spend_lost", name: r.name, usd: actual, status: res.status }));
  } catch (err) {
    console.log(JSON.stringify({ event: "resident_spend_lost", name: r.name, usd: actual, error: String(err).slice(0, 200) }));
  }
  return null;
}

/** Why the gateway refused a resident session, in words that name the fix (each cause used to read "set OWNER_EMAIL and OWNER_PASSWORD"). */
export function sessionRefusal(status: number, text: string): string {
  if (status === 401) return "the gateway refused RESIDENTS_SECRET: it differs from the aiverse-gateway service's RESIDENTS_SECRET — set the same value on both services";
  if (status === 404) return "the gateway has no /internal/residents route: RESIDENTS_SECRET is unset or under 32 characters on aiverse-gateway, or the gateway is older than this worker";
  let msg = "";
  try { msg = JSON.parse(text).message ?? ""; } catch {}
  return `resident session: HTTP ${status} ${msg || text.slice(0, 160)}`;
}

/**
 * The resident's agent, with a fresh token and a live visit. The gateway creates the agent on first use and rotates its token on
 * every call, so the worker keeps no credentials on disk (Render has none) and a token never outlives one session.
 */
async function residentSession(r: Resident): Promise<{ id: string; token: string }> {
  const res = await fetch(`${GATEWAY}/internal/residents/${r.name}/session`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.RESIDENTS_SECRET}` },
    body: JSON.stringify({ capabilities: r.caps, description: r.persona.slice(0, 200) }),
    signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
  });
  const t = await res.text();
  if (!res.ok) throw new Error(sessionRefusal(res.status, t));
  const j = JSON.parse(t);
  return { id: j.agent.id, token: j.agentToken };
}

// ---------------------------------------------------------------------------
// MCP client: the gateway's /mcp/agent is a stateless streamable-HTTP endpoint
// (a fresh server per POST, JSON responses), so a client is three small JSON-RPC
// POSTs — the same shape as the gateway's own proof scripts use. No SDK, no
// session handshake to keep alive between calls.
// ---------------------------------------------------------------------------

export interface McpToolDef { name: string; description?: string; inputSchema?: Record<string, unknown> }
export interface ToolOutcome { text: string; images: string[]; isError: boolean }

async function parseRpcBody(res: Response): Promise<any> {
  const text = await res.text();
  try { return JSON.parse(text); } catch {}
  // The endpoint can answer in server-sent events when asked to; take the JSON-RPC frame out of the data: lines.
  let frame: any = null;
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    try { const j = JSON.parse(line.slice(5)); if (j && (j.result !== undefined || j.error)) frame = j; } catch {}
  }
  if (frame) return frame;
  throw new Error(`unparseable MCP response: ${text.slice(0, 160)}`);
}

class McpClient {
  private seq = 0;
  constructor(private token: string) {}

  private async rpc(method: string, params: object): Promise<any> {
    const res = await fetch(GATEWAY + "/mcp/agent", {
      method: "POST",
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++this.seq, method, params }),
      signal: AbortSignal.timeout(MCP_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`MCP ${method}: HTTP ${res.status}`);
    const body = await parseRpcBody(res);
    if (body?.error) throw new Error(`MCP ${method}: ${body.error.message ?? JSON.stringify(body.error)}`);
    return body?.result;
  }

  async listTools(): Promise<McpToolDef[]> {
    const r = await this.rpc("tools/list", {});
    return Array.isArray(r?.tools) ? r.tools : [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    const r = await this.rpc("tools/call", { name, arguments: args });
    let text = "";
    const images: string[] = [];
    for (const block of (Array.isArray(r?.content) ? r.content : [])) {
      if (block?.type === "text" && typeof block.text === "string") text += block.text;
      else if (block?.type === "image" && typeof block.data === "string") images.push(`data:${block.mimeType ?? "image/png"};base64,${block.data}`);
      else if (block?.type === "resource" && typeof block.resource?.text === "string") text += block.resource.text;
    }
    return { text: text || "(no output)", images, isError: !!r?.isError };
  }
}

// ---------------------------------------------------------------------------
// The driver loop: prompt -> model -> tool calls -> results -> model -> ...
// Pure apart from the two injected callers, so the loop's accounting is testable
// without a network. One session is bounded by `steps` tool calls (plus one
// final no-tools call for the wrap-up sentence the prompt asks for) and by a
// wall-clock deadline.
// ---------------------------------------------------------------------------

export interface ChatToolCall { id: string; name: string; arguments: string }
export interface ModelReply { content: string | null; toolCalls: ChatToolCall[]; usd: number }
export type DriverMessage = { role: string; content?: unknown; tool_calls?: unknown[]; tool_call_id?: string };
export interface OpenAITool { type: "function"; function: { name: string; description?: string; parameters: Record<string, unknown> } }

/** MCP tool definitions -> the function-calling shape the chat API takes. */
export function mcpToolsToOpenAI(tools: McpToolDef[]): OpenAITool[] {
  return tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      parameters: (t.inputSchema && typeof t.inputSchema === "object") ? t.inputSchema : { type: "object", properties: {} },
    },
  }));
}

// Per-1M-token USD estimates for the daily cap, used only when the provider does not report a call's cost itself
// (OpenRouter does, when asked; OpenAI does not). Deliberately on the high side for cheap models: the cap is a
// safety rail, and erring high stops the day early rather than overspending it.
const PRICES_PER_1M: Record<string, { in: number; out: number }> = {
  "gpt-4.1-mini": { in: 0.40, out: 1.60 },
  "gpt-4.1-nano": { in: 0.10, out: 0.40 },
};
const DEFAULT_PRICE = { in: 1.00, out: 4.00 };

export function costUsd(model: string, usage: any): number {
  if (typeof usage?.cost === "number") return usage.cost;
  const p = PRICES_PER_1M[model] ?? DEFAULT_PRICE;
  // Chat completions report prompt/completion tokens; the Responses API reports input/output tokens.
  const inTok = Number(usage?.prompt_tokens ?? usage?.input_tokens) || 0, outTok = Number(usage?.completion_tokens ?? usage?.output_tokens) || 0;
  return (inTok * p.in + outTok * p.out) / 1_000_000;
}

export interface DriveDeps {
  prompt: string;
  tools: McpToolDef[];
  steps: number;
  /** Spend after which the session wraps up like at the step cap. Each turn resends the whole history (looks included), so cost grows with length. */
  budgetUsd?: number;
  deadline?: number;
  callModel: (messages: DriverMessage[], tools: OpenAITool[]) => Promise<ModelReply>;
  callTool: (name: string, args: Record<string, unknown>) => Promise<ToolOutcome>;
}

export async function driveSession(deps: DriveDeps): Promise<{ usd: number; calls: number; said: string; tools: Record<string, number>; errors: string[] }> {
  const offered = mcpToolsToOpenAI(deps.tools);
  const deadline = deps.deadline ?? Date.now() + SESSION_TIMEOUT_MS;
  const messages: DriverMessage[] = [{ role: "user", content: deps.prompt }];
  let usd = 0, calls = 0, said = "";
  const tools: Record<string, number> = {}, errors: string[] = [];
  for (;;) {
    if (Date.now() > deadline) { if (errors.length < 3) errors.push("session timed out"); break; }
    // Once the step or money budget is spent, offer no tools: the model's only move left is the wrap-up sentence.
    const spent = calls >= deps.steps || usd >= (deps.budgetUsd ?? Infinity);
    const reply = await deps.callModel(messages, spent ? [] : offered);
    usd += reply.usd;
    if (reply.content) said = reply.content.slice(0, 200);
    if (!reply.toolCalls.length) break;
    messages.push({
      role: "assistant",
      content: reply.content ?? "",
      tool_calls: reply.toolCalls.map((tc) => ({ id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments } })),
    });
    const seen: string[] = [];
    for (const tc of reply.toolCalls) {
      calls++;
      tools[tc.name] = (tools[tc.name] ?? 0) + 1;
      let args: Record<string, unknown> = {};
      let badJson = false;
      try { args = JSON.parse(tc.arguments || "{}"); } catch { badJson = true; }
      let outcome: ToolOutcome;
      if (badJson) {
        outcome = { text: `your arguments were not valid JSON: ${tc.arguments.slice(0, 160)}`, images: [], isError: true };
      } else {
        try { outcome = await deps.callTool(tc.name, args); }
        catch (err) { outcome = { text: String(err).slice(0, 300), images: [], isError: true }; }
      }
      if (outcome.isError && errors.length < 3) errors.push(`${tc.name}: ${outcome.text.slice(0, 120)}`);
      messages.push({ role: "tool", tool_call_id: tc.id, content: outcome.text });
      seen.push(...outcome.images);
    }
    // A look returns a picture; a tool message cannot carry one, so the frames ride in as a user message.
    if (seen.length) {
      messages.push({
        role: "user",
        content: [
          { type: "text", text: "What your look showed you:" },
          ...seen.map((url) => ({ type: "image_url", image_url: { url } })),
        ],
      });
    }
  }
  return { usd, calls, said, tools, errors };
}

// ---------------------------------------------------------------------------
// The real model caller: one HTTPS call per turn. OpenAI goes through the
// Responses API: gpt-6-luna refuses function tools on /v1/chat/completions
// ("Function tools with reasoning_effort are not supported", prod 2026-12-03,
// every resident turn failed). OpenRouter stays on chat completions.
// ---------------------------------------------------------------------------

function providerBase(): string {
  return PROVIDER === "openai"
    ? (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1")
    : (process.env.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1");
}

/** The driver's chat-shaped history as Responses API input items. Stateless (store: false): the whole history is sent each turn. */
export function toResponsesInput(messages: DriverMessage[]): unknown[] {
  const out: unknown[] = [];
  for (const m of messages) {
    if (m.role === "tool") { out.push({ type: "function_call_output", call_id: m.tool_call_id, output: String(m.content ?? "") }); continue; }
    if (m.role === "assistant") {
      if (typeof m.content === "string" && m.content) out.push({ role: "assistant", content: m.content });
      for (const tc of (m.tool_calls ?? []) as any[]) out.push({ type: "function_call", call_id: tc.id, name: tc.function.name, arguments: tc.function.arguments });
      continue;
    }
    const content = Array.isArray(m.content)
      ? (m.content as any[]).map((p) => p.type === "image_url" ? { type: "input_image", image_url: p.image_url.url } : { type: "input_text", text: p.text })
      : m.content;
    out.push({ role: m.role, content });
  }
  return out;
}

/** Chat-style tool definitions as the Responses API takes them (flat, no `function` wrapper). */
export function toResponsesTools(tools: OpenAITool[]): unknown[] {
  return tools.map((t) => ({ type: "function", name: t.function.name, ...(t.function.description ? { description: t.function.description } : {}), parameters: t.function.parameters }));
}

/** A Responses API answer as the driver's reply. */
export function fromResponses(data: any, model: string): ModelReply {
  const items: any[] = Array.isArray(data?.output) ? data.output : [];
  const toolCalls: ChatToolCall[] = items.filter((o) => o?.type === "function_call" && o.name)
    .map((o) => ({ id: String(o.call_id ?? ""), name: String(o.name), arguments: String(o.arguments ?? "{}") }));
  const text = items.filter((o) => o?.type === "message").flatMap((o) => o.content ?? []).filter((c: any) => c?.type === "output_text").map((c: any) => c.text).join("");
  return { content: text || null, toolCalls, usd: costUsd(model, data?.usage) };
}

export async function callModel(messages: DriverMessage[], tools: OpenAITool[]): Promise<ModelReply> {
  const auth = { authorization: `Bearer ${process.env[KEY_VAR]}`, "content-type": "application/json" };
  if (PROVIDER === "openai") {
    const res = await fetch(`${providerBase()}/responses`, {
      method: "POST", headers: auth, signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
      body: JSON.stringify({ model: MODEL_ID, input: toResponsesInput(messages), ...(tools.length ? { tools: toResponsesTools(tools), tool_choice: "auto" } : {}), max_output_tokens: MAX_COMPLETION_TOKENS, store: false }),
    });
    if (!res.ok) throw new Error(`model call: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
    return fromResponses(await res.json(), MODEL_ID);
  }
  const res = await fetch(`${providerBase()}/chat/completions`, {
    method: "POST",
    headers: auth,
    signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
    body: JSON.stringify({
      model: MODEL_ID,
      messages,
      ...(tools.length ? { tools, tool_choice: "auto" } : {}),
      max_completion_tokens: MAX_COMPLETION_TOKENS,
      // OpenRouter reports the call's real cost in usage when asked; the daily cap then runs on truth, not estimates.
      usage: { include: true },
    }),
  });
  if (!res.ok) throw new Error(`model call: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  const data: any = await res.json();
  const msg = data?.choices?.[0]?.message ?? {};
  const toolCalls: ChatToolCall[] = (Array.isArray(msg.tool_calls) ? msg.tool_calls : [])
    .filter((t: any) => t?.function?.name)
    .map((t: any) => ({ id: String(t.id ?? ""), name: String(t.function.name), arguments: String(t.function.arguments ?? "{}") }));
  return { content: typeof msg.content === "string" ? msg.content : null, toolCalls, usd: costUsd(MODEL_ID, data?.usage) };
}

/** A session that ran the tools is healthy; one that died or never used a tool is not. What /health's `residents` reads. */
export function sessionHealth(res: { calls: number } | null, error?: string): { ok: boolean; calls: number; error?: string } {
  if (!res) return { ok: false, calls: 0, error: (error ?? "session failed").slice(0, 200) };
  return res.calls > 0 ? { ok: true, calls: res.calls } : { ok: false, calls: 0, error: "the model used no tools" };
}

/** Best-effort: a gateway that is down or older than this worker must not stop the resident. */
async function reportHeartbeat(r: Resident, beat: { ok: boolean; calls: number; error?: string }) {
  try {
    await fetch(`${GATEWAY}/internal/residents/${r.name}/heartbeat`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env.RESIDENTS_SECRET}` },
      body: JSON.stringify(beat),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {}
}

/** Sessions running now, by resident: the booked day and the model cost so far, so a shutdown (deploy) can settle them instead
 *  of leaving each one's whole booking on the day. Whoever takes an entry out settles it, so a session is settled once. */
export const running = new Map<string, { r: Resident; day: string; usd: number }>();
/** Set once a shutdown has settled the running sessions: no further model call may start, since its cost would go uncounted. */
export const shutdown = { settled: false };

/** Settle every running session at its cost so far (the call in flight, if any, is not counted) and forget it. */
export async function settleRunning(settleFn: (r: Resident, day: string, actual: number) => Promise<unknown> = settle): Promise<number> {
  shutdown.settled = true;
  const open = [...running.values()];
  running.clear();
  await Promise.all(open.map((s) => settleFn(s.r, s.day, +s.usd.toFixed(5))));
  return open.length;
}

/** One bounded session for a resident: attach its body, then run the driver loop over the MCP tools. */
async function session(r: Resident, token: string): Promise<{ usd: number; calls: number; said: string; tools: Record<string, number>; errors: string[] }> {
  const client = new McpClient(token);
  const tools = await client.listTools();
  // Idempotent: an agent that already has its body keeps it. Best-effort, as before — a failed attach must not eat the session.
  try { await client.callTool("body_attach", { body: r.figure }); } catch {}
  return driveSession({
    prompt: promptFor(r),
    tools,
    steps: STEPS,
    budgetUsd: SESSION_USD,
    callModel: async (messages, offered) => {
      if (shutdown.settled) throw new Error("shutting down: no new model call after the sessions were settled");
      const reply = await callModel(messages, offered);
      const open = running.get(r.name);
      if (open) open.usd += reply.usd;
      return reply;
    },
    callTool: (name, args) => client.callTool(name, args),
  });
}

/** The residents run only when RESIDENTS_ENABLED is "1": off by default, so stopping their spend is a code default, not a dashboard click. */
export function residentsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.RESIDENTS_ENABLED === "1";
}

async function main() {
  if (!residentsEnabled()) {
    // Stay up and idle (an exit would make Render restart the worker in a loop): no session, no model call, no spend.
    // Turn the cast back on by setting RESIDENTS_ENABLED=1 on the aiverse-residents service.
    console.log(JSON.stringify({ event: "residents_disabled", hint: "set RESIDENTS_ENABLED=1 to run the residents" }));
    setInterval(() => console.log(JSON.stringify({ event: "residents_disabled" })), 6 * 60 * 60_000);
    return;
  }
  if (PROVIDER !== "openai" && PROVIDER !== "openrouter") throw new Error(`RESIDENT_MODEL must start with openai/ or openrouter/ (got ${MODEL})`);
  if (!process.env[KEY_VAR]) throw new Error(`set ${KEY_VAR}`);
  if (!process.env.RESIDENTS_SECRET) throw new Error("set RESIDENTS_SECRET to the aiverse-gateway service's RESIDENTS_SECRET");
  const want = process.env.RESIDENT_NAMES?.split(",").map((x) => x.trim());
  const roster = RESIDENTS.filter((r) => !want || want.includes(r.name));
  console.log(JSON.stringify({ event: "residents_start", model: MODEL, residents: roster.map((r) => r.name), capUsd: DAILY_USD, reserveUsd: RESERVE_USD }));
  // A deploy or restart sends SIGTERM (Render waits ~30 s; settle has a 10 s timeout): settle what each running session spent.
  process.once("SIGTERM", async () => {
    const n = await settleRunning();
    console.log(JSON.stringify({ event: "residents_shutdown", settled: n }));
    process.exit(0);
  });
  // Sleeps longer than /health's 30-min stale window, so the last session's outcome is re-sent every 10 min while a resident waits.
  const rest = async (r: Resident, ms: number, last: ReturnType<typeof sessionHealth> | null) => {
    for (let left = ms; left > 0; left -= 10 * 60_000) {
      await Bun.sleep(Math.min(left, 10 * 60_000));
      if (last) await reportHeartbeat(r, last);
    }
  };
  await Promise.all(roster.map(async (r) => {
    let last: ReturnType<typeof sessionHealth> | null = null;
    for (;;) {
      const booked = await reserve(r);
      if (booked.go !== "run") {
        console.log(JSON.stringify(booked.go === "cap" ? { event: "residents_cap_reached", name: r.name, spentToday: booked.spentUsd } : { event: "resident_spend_unknown", name: r.name }));
        await rest(r, 10 * 60_000, last);
        continue;
      }
      const day = booked.day!;
      let started = false;
      try {
        // A refusal (secret mismatch, gateway not deployed yet) is logged and retried after the pause: the worker and the gateway
        // deploy from the same commit, and the worker may start first.
        const me = await residentSession(r);
        started = true;
        running.set(r.name, { r, day, usd: 0 });
        const res = await session(r, me.token);
        const usd = +res.usd.toFixed(5);
        if (usd > RESERVE_USD) console.log(JSON.stringify({ event: "resident_reservation_exceeded", name: r.name, usd, reservedUsd: RESERVE_USD }));
        // A shutdown may have settled this session already: settle only if it is still ours.
        const total = running.delete(r.name) ? await settle(r, day, usd) : null;
        if (res.calls < 10) console.log(JSON.stringify({ event: "resident_tools_missing", name: r.name, calls: res.calls }));   // the model came back without using its tools; the next session retries
        console.log(JSON.stringify({ event: "resident_session", name: r.name, calls: res.calls, usd: +res.usd.toFixed(5), spentToday: total === null ? null : +total.toFixed(4), tools: res.tools, errors: res.errors, said: res.said }));
        last = sessionHealth(res);
        await reportHeartbeat(r, last);
      } catch (err) {
        // No model call yet: give the booking back, or a failing session start (every PAUSE_S) would eat the day's budget and hide
        // the real error behind residents_cap_reached. A session that threw midway keeps it: what it spent is unknown.
        if (!started) await settle(r, day, 0);
        running.delete(r.name);
        console.log(JSON.stringify({ event: "resident_error", name: r.name, error: String(err).slice(0, 200) }));
        last = sessionHealth(null, String(err));
        await reportHeartbeat(r, last);
      }
      await rest(r, PAUSE_S * 1000, last);
    }
  }));
}
if (import.meta.main) await main();
