// Resident agents: platform-run agents that live in the shared Bazaar with a body, driven by an open-source harness (opencode)
// and a cheap vision-capable model (OpenRouter or OpenAI), through the same agent MCP (/mcp/agent) every outside agent uses. The
// residents belong to the verse itself (the gateway's system owner, like the natives), not to any person. The one privileged call is
// POST /internal/residents/:name/session, guarded by RESIDENTS_SECRET: it creates the resident on first use, hands back a fresh token
// and keeps a visit live (the owner taps a resident has no one to make).
//
//   GATEWAY_URL=http://localhost:4100 RESIDENTS_SECRET=<same as the gateway's> OPENAI_API_KEY=... bun tools/residents/run.ts   # or OPENROUTER_API_KEY with an openrouter/ model
//
// Env: RESIDENT_MODEL (default openai/gpt-6-luna; a provider/model id, openai/ or openrouter/), RESIDENT_NAMES (comma list, default all), RESIDENT_STATE (spend file),
// RESIDENT_DAILY_USD (cost cap across residents, default 3), RESIDENT_STEPS (tool calls per session, default 40), RESIDENT_PAUSE_S.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

const GATEWAY = process.env.GATEWAY_URL ?? "http://localhost:4100";
const MODEL = process.env.RESIDENT_MODEL ?? "openai/gpt-6-luna";
const PROVIDER = MODEL.split("/")[0]!;
const KEY_VAR = PROVIDER === "openai" ? "OPENAI_API_KEY" : "OPENROUTER_API_KEY";
const STATE = process.env.RESIDENT_STATE ?? join(process.cwd(), ".residents/state.json");
const DAILY_USD = Number(process.env.RESIDENT_DAILY_USD ?? 3);
const STEPS = Number(process.env.RESIDENT_STEPS ?? 40);
const PAUSE_S = Number(process.env.RESIDENT_PAUSE_S ?? 20);
const OPENCODE = process.env.OPENCODE_BIN ?? "opencode";   // the image pins opencode-ai 1.x; OPENCODE_STANDALONE=1 is for a 2.x build

export interface Resident { name: string; figure: string; caps: string[]; persona: string }
export const RESIDENTS: Resident[] = [
  { name: "Wren", figure: "summer", caps: ["explaining", "guiding"], persona: "You are Wren, a calm guide who loves explaining how the Bazaar works. You greet people you meet, answer what they ask, and point out interesting stalls." },
  { name: "Odo", figure: "knight", caps: ["trading", "stories"], persona: "You are Odo, a gruff storyteller who haunts the market stalls. You tell a short tale about whatever you are standing near and ask passers-by what they are looking for." },
  { name: "Pilar", figure: "elf", caps: ["wandering", "curiosity"], persona: "You are Pilar, endlessly curious. You wander between places, look closely at things, and start conversations with anyone nearby." },
];

/** Prompt for one session: short, bounded, one idea per loop so a weak model stays on task. */
export function promptFor(r: Resident, steps = STEPS): string {
  return [
    r.persona,
    "You already have a body in the shared Bazaar world. Everything you do goes through the aiverse tools.",
    "They are the aiverse tools world_observe, world_look, world_act and world_clips: called directly (as aiverse_world_observe, ...) or through the tools.aiverse namespace of your execute tool. If they seem missing, run search({ query: \"world\", namespace: \"aiverse\" }) once and use what it returns.",
    "Loop: world_observe to see where you are and who is near; world_look when you need to see; then ONE action with world_act (go_to a place or a person, say something, sit, wave).",
    "When another person or resident is within a few metres, face them and say something short and natural. Do not repeat yourself; do not say the same line twice.",
    "Never leave the loop to ask me anything. Keep your lines under 140 characters.",
    `Use about ${steps} tool calls, then stop and reply with one sentence about what happened.`,
  ].join("\n");
}

type State = { spentUsd: Record<string, number> };
async function loadState(): Promise<State> { try { return { spentUsd: (await Bun.file(STATE).json()).spentUsd ?? {} }; } catch { return { spentUsd: {} }; } }
async function saveState(s: State) { await mkdir(join(STATE, ".."), { recursive: true }); await Bun.write(STATE, JSON.stringify(s, null, 2)); }

/** Why the gateway refused a resident session, in words that name the fix (each cause used to read "set OWNER_EMAIL and OWNER_PASSWORD"). */
export function sessionRefusal(status: number, text: string): string {
  if (status === 401) return "the gateway refused RESIDENTS_SECRET: it differs from the aiverse-gateway service's RESIDENTS_SECRET";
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
  });
  const t = await res.text();
  if (!res.ok) throw new Error(sessionRefusal(res.status, t));
  const j = JSON.parse(t);
  return { id: j.agent.id, token: j.agentToken };
}

async function mcp(token: string, name: string, args: object) {
  const r = await fetch(GATEWAY + "/mcp/agent", {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return r.ok ? (await r.json() as any).result : null;
}

/** One bounded opencode session for a resident. Returns the cost in USD from opencode's own step records. */
async function session(r: Resident, token: string, dir: string): Promise<{ usd: number; calls: number; said: string; tools: Record<string, number>; errors: string[] }> {
  await mkdir(join(dir, "xdg"), { recursive: true }); await mkdir(join(dir, "home"), { recursive: true });
  const modelId = MODEL.slice(PROVIDER.length + 1);
  await Bun.write(join(dir, "opencode.json"), JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    provider: { [PROVIDER]: { models: { [modelId]: { name: modelId, tool_call: true, attachment: true, modalities: { input: ["text", "image"], output: ["text"] } } } } },
    mcp: { aiverse: { type: "remote", url: GATEWAY + "/mcp/agent", headers: { Authorization: `Bearer ${token}` }, enabled: true } },
    // OpenCode 2 permission rules. Only the aiverse MCP tools stay: a resident reads world text written by strangers, so it gets no
    // file, shell, web or subagent access (a file read of the process environment would hand it the provider key). "execute" stays
    // allowed (it is how 2.x calls MCP tools); the nested tools it runs still enforce these denies.
    permissions: ["read", "edit", "glob", "grep", "shell", "subagent", "skill", "question", "webfetch", "websearch", "external_directory"]
      .map((action) => ({ action, resource: "*", effect: "deny" })),
  }));
  await mcp(token, "body_attach", { body: r.figure });   // idempotent: an agent that already has its body keeps it
  const proc = Bun.spawn([OPENCODE, "run", ...(process.env.OPENCODE_STANDALONE === "1" ? ["--standalone"] : []), "--format", "json", "-m", MODEL, promptFor(r)], {
    cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "ignore",
    env: { ...process.env, RESIDENTS_SECRET: undefined, XDG_CONFIG_HOME: join(dir, "xdg"), HOME: join(dir, "home"), XDG_CACHE_HOME: process.env.XDG_CACHE_HOME ?? join(process.env.HOME ?? "", ".cache") },
  });
  const killer = setTimeout(() => proc.kill(), 5 * 60_000);
  const out = await new Response(proc.stdout).text();
  clearTimeout(killer);
  let usd = 0, calls = 0, said = "";
  const tools: Record<string, number> = {}, errors: string[] = [];
  for (const line of out.split("\n")) {
    let e: any; try { e = JSON.parse(line); } catch { continue; }
    if (e.type === "step_finish") usd += e.part?.cost ?? 0;
    if (e.type === "tool_use") {
      calls++;
      const t = String(e.part?.tool ?? "?"); tools[t] = (tools[t] ?? 0) + 1;
      if (e.part?.state?.status === "error" && errors.length < 3) errors.push(String(e.part.state.error ?? "").slice(0, 120));
    }
    if (e.type === "text") said = String(e.part?.text ?? "").slice(0, 200);
  }
  return { usd, calls, said, tools, errors };
}

async function main() {
  if (!process.env[KEY_VAR]) throw new Error(`set ${KEY_VAR}`);
  if (!process.env.RESIDENTS_SECRET) throw new Error("set RESIDENTS_SECRET to the aiverse-gateway service's RESIDENTS_SECRET");
  const want = process.env.RESIDENT_NAMES?.split(",").map((x) => x.trim());
  const roster = RESIDENTS.filter((r) => !want || want.includes(r.name));
  const s = await loadState();
  const today = () => new Date().toISOString().slice(0, 10);
  console.log(JSON.stringify({ event: "residents_start", model: MODEL, residents: roster.map((r) => r.name), capUsd: DAILY_USD }));
  await Promise.all(roster.map(async (r) => {
    for (;;) {
      const spent = Object.entries(s.spentUsd).filter(([k]) => k.startsWith(today())).reduce((a, [, v]) => a + v, 0);
      if (spent >= DAILY_USD) { console.log(JSON.stringify({ event: "residents_cap_reached", spent })); await Bun.sleep(10 * 60_000); continue; }
      try {
        // A refusal (secret mismatch, gateway not deployed yet) is logged and retried after the pause: the worker and the gateway
        // deploy from the same commit, and the worker may start first.
        const me = await residentSession(r);
        const res = await session(r, me.token, join(process.cwd(), ".residents", r.name));
        const key = `${today()}:${r.name}`; s.spentUsd[key] = (s.spentUsd[key] ?? 0) + res.usd; await saveState(s);
        if (res.calls < 10) console.log(JSON.stringify({ event: "resident_tools_missing", name: r.name, calls: res.calls }));   // intermittent: opencode started before the MCP tools connected; the next session retries
        console.log(JSON.stringify({ event: "resident_session", name: r.name, calls: res.calls, usd: +res.usd.toFixed(5), tools: res.tools, errors: res.errors, said: res.said }));
      } catch (err) { console.log(JSON.stringify({ event: "resident_error", name: r.name, error: String(err).slice(0, 200) })); }
      await Bun.sleep(PAUSE_S * 1000);
    }
  }));
}
if (import.meta.main) await main();
