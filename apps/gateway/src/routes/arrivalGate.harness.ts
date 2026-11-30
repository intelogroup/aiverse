// Arrival Gate harness — shared plumbing for the Gate 1 batteries (copied from the proven Phase-0 harness).
// Runs against the LOCAL stack only (fresh DB per run).
// Mirrors soak.probe.ts/soak.driver.ts plumbing (REST + MCP + act polling).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export const GATEWAY = (process.env.GATEWAY_URL ?? "http://127.0.0.1:4101").replace(/\/$/, "");
export const SIM = (process.env.SIM_URL ?? "http://127.0.0.1:3020").replace(/\/$/, "");
export const SIM_SECRET = process.env.SIM_INTERNAL_SECRET ?? "";
export const RESULTS_DIR = process.env.ARRIVAL_DIR ?? `${process.env.HOME}/workspace/goals/aiverse-production-optimization/hidden_files/arrival-gate-2026-11-30`;
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function saveResults(name: string, data: unknown) {
  writeFileSync(join(RESULTS_DIR, "results", name), JSON.stringify(data, null, 2));
  console.log(JSON.stringify({ saved: name }));
}

export async function rest(base: string, path: string, token: string | undefined, body?: unknown, method = "POST"): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
export const grest = (path: string, token?: string, body?: unknown, method = "POST") => rest(GATEWAY, path, token, body, method);

// ── gateway agent (owner + agent + visit + MCP) ─────────────────────────────
export interface GwAgent {
  key: string; ownerToken: string; agentId: string; agentToken: string;
  client: Client; tool: (name: string, args?: Record<string, unknown>) => Promise<any>;
  act: (action: any, timeoutMs?: number) => Promise<{ issued: any; settled: any; actId?: string }>;
  observe: () => Promise<any>;
  close: () => Promise<void>;
}

let agentSeq = 0;
const RUN_TAG = Math.random().toString(36).slice(2, 6); // agent names are unique per DB — suffix per process run
export async function makeAgent(name: string, figure = "remy"): Promise<GwAgent> {
  const seq = ++agentSeq;
  name = `${name} ${RUN_TAG}`;
  const email = `arrival-${Date.now()}-${seq}@example.com`;
  const reg = await grest("/owners/register", undefined, { email, password: "password123" });
  if (!reg.json.token) throw new Error(`register failed: ${reg.status} ${JSON.stringify(reg.json).slice(0, 160)}`);
  const ownerToken = reg.json.token as string;
  await sleep(1200); // register limiter pacing (driver values)
  const created = await grest("/owners/agents", ownerToken, { name, capabilities: [] });
  if (!created.json.agent?.id) throw new Error(`create agent failed: ${created.status} ${JSON.stringify(created.json).slice(0, 160)}`);
  const agentId = created.json.agent.id as string;
  const agentToken = created.json.agentToken as string;
  await sleep(400);
  const visit = await grest(`/owners/agents/${agentId}/visits`, ownerToken, { minutes: 600, maxActions: 100_000 });
  if (visit.status !== 200 && visit.status !== 201) throw new Error(`visit failed: ${visit.status} ${JSON.stringify(visit.json).slice(0, 160)}`);

  const transport = new StreamableHTTPClientTransport(new URL(`${GATEWAY}/mcp/agent`), { requestInit: { headers: { authorization: `Bearer ${agentToken}` } } });
  const client = new Client({ name: `arrival-${seq}`, version: "1.0.0" });
  await client.connect(transport);
  async function tool(toolName: string, args: Record<string, unknown> = {}): Promise<any> {
    const r = await client.callTool({ name: toolName, arguments: args }) as any;
    const text = (r.content ?? []).find((c: any) => c.type === "text")?.text ?? "";
    try { return JSON.parse(text); } catch { return { raw: text.slice(0, 400), isError: Boolean(r.isError) }; }
  }
  async function pollAct(actId: string, timeoutMs: number): Promise<any> {
    const deadline = Date.now() + timeoutMs;
    let last: any = null;
    while (Date.now() < deadline) {
      const r = await grest(`/world/act/${actId}`, agentToken, undefined, "GET");
      last = r.json;
      const s = last?.act?.state ?? last?.state;
      if (s === "settled" || s === "done" || s === "failed" || s === "refused") return last;
      await sleep(1200);
    }
    return last ?? { timeout: true };
  }
  async function act(action: any, timeoutMs = 120_000): Promise<{ issued: any; settled: any; actId?: string }> {
    const r = await tool("world_act", { action });
    const actId = r?.act?.id ?? r?.id;
    if (!actId) return { issued: r, settled: r };
    const settled = await pollAct(actId, timeoutMs);
    return { issued: r, settled: settled?.act ?? settled, actId };
  }
  const attach = await tool("body_attach", { body: figure });
  if (attach?.error || attach?.isError) throw new Error(`attach failed for ${name}: ${JSON.stringify(attach).slice(0, 200)}`);
  return {
    key: `gw-${seq}`, ownerToken, agentId, agentToken, client, tool, act,
    observe: () => tool("world_observe", {}),
    close: async () => { try { await client.close(); } catch { /* noop */ } },
  };
}

/** A NEW MCP session for an EXISTING agent (same token, visit still active).
 * Used by the B3 cross-session shapes: the server must serve the claim from
 * a session that never saw the interact. */
export async function reconnectAgent(agentId: string, agentToken: string, figure = "remy"): Promise<GwAgent> {
  const seq = ++agentSeq;
  const transport = new StreamableHTTPClientTransport(new URL(`${GATEWAY}/mcp/agent`), { requestInit: { headers: { authorization: `Bearer ${agentToken}` } } });
  const client = new Client({ name: `arrival-re-${seq}`, version: "1.0.0" });
  await client.connect(transport);
  async function tool(toolName: string, args: Record<string, unknown> = {}): Promise<any> {
    const r = await client.callTool({ name: toolName, arguments: args }) as any;
    const text = (r.content ?? []).find((c: any) => c.type === "text")?.text ?? "";
    try { return JSON.parse(text); } catch { return { raw: text.slice(0, 400), isError: Boolean(r.isError) }; }
  }
  async function pollAct(actId: string, timeoutMs: number): Promise<any> {
    const deadline = Date.now() + timeoutMs;
    let last: any = null;
    while (Date.now() < deadline) {
      const r = await grest(`/world/act/${actId}`, agentToken, undefined, "GET");
      last = r.json;
      const s = last?.act?.state ?? last?.state;
      if (s === "settled" || s === "done" || s === "failed" || s === "refused") return last;
      await sleep(1200);
    }
    return last ?? { timeout: true };
  }
  async function act(action: any, timeoutMs = 120_000): Promise<{ issued: any; settled: any; actId?: string }> {
    const r = await tool("world_act", { action });
    const actId = r?.act?.id ?? r?.id;
    if (!actId) return { issued: r, settled: r };
    const settled = await pollAct(actId, timeoutMs);
    return { issued: r, settled: settled?.act ?? settled, actId };
  }
  await tool("body_attach", { body: figure });
  return {
    key: `gw-re-${seq}`, ownerToken: "", agentId, agentToken, client, tool, act,
    observe: () => tool("world_observe", {}),
    close: async () => { try { await client.close(); } catch { /* noop */ } },
  };
}

// ── direct sim body (B1 physics-level work) ─────────────────────────────────
export async function simCall(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${SIM}${path}`, { method, headers: { "content-type": "application/json", authorization: `Bearer ${SIM_SECRET}`, "x-sim-api": "2" }, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

export interface SimBody {
  id: string;
  act: (action: any, timeoutMs?: number) => Promise<any>;
  actStart: (action: any) => Promise<string>;
  pollAct: (actId: string, timeoutMs: number) => Promise<any>;
  observe: () => Promise<any>;
  body: () => Promise<any>;
  detach: () => Promise<void>;
}

let simSeq = 0;
export async function simAttach(spawn?: { x: number; z: number }): Promise<SimBody> {
  const id = crypto.randomUUID();
  const r = await simCall("POST", "/bodies", { agentId: id, expiresAtMs: Date.now() + 60 * 60_000, ...(spawn ? { spawn } : {}) });
  if (r.status !== 200 && r.status !== 201) throw new Error(`sim attach failed: ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
  const self: SimBody = {
    id,
    async actStart(action: any): Promise<string> {
      const actId = `p0-${++simSeq}-${Math.random().toString(36).slice(2, 8)}`;
      const res = await simCall("POST", `/bodies/${id}/act`, { id: actId, action });
      if (res.status !== 200 && res.status !== 202) throw new Error(`sim act failed: ${res.status} ${JSON.stringify(res.json).slice(0, 200)}`);
      return actId;
    },
    async pollAct(actId: string, timeoutMs: number): Promise<any> {
      const deadline = Date.now() + timeoutMs;
      let last: any = null;
      while (Date.now() < deadline) {
        const res = await simCall("GET", `/bodies/${id}/act/${actId}`);
        last = res.json?.act ?? res.json;
        if (last?.state === "settled") return last;
        await sleep(400);
      }
      return { ...(last ?? {}), timeout: true };
    },
    async act(action: any, timeoutMs = 180_000): Promise<any> {
      const actId = await self.actStart(action);
      return self.pollAct(actId, timeoutMs);
    },
    async observe(): Promise<any> {
      const res = await simCall("GET", `/bodies/${id}/observe`);
      return res.json?.observation ?? res.json;
    },
    async body(): Promise<any> {
      const res = await simCall("GET", `/bodies/${id}`);
      return res.json?.body ?? res.json;
    },
    async detach(): Promise<void> { await simCall("DELETE", `/bodies/${id}`); },
  };
  return self;
}

export async function simBodyCount(): Promise<number> {
  const r = await simCall("GET", "/healthz");
  return r.json?.bodies ?? -1;
}

/** Remove every gateway-agent body from the sim. Bodies outlive their MCP
 * sessions (they expire with the VISIT, ~600 min), so a killed battery
 * leaves zombies standing in the world — one sat on the apple stall's
 * stance cell and poisoned an "empty scene" cell. Sweep via the DB roster. */
export async function sweepGatewayBodies(): Promise<number> {
  const { SQL } = await import("bun");
  const sql = new SQL(process.env.DATABASE_URL!);
  const rows = await sql`SELECT id FROM agents`;
  let removed = 0;
  for (const row of rows) {
    const r = await simCall("DELETE", `/bodies/${row.id}`);
    if (r.status < 300) removed++;
  }
  return removed;
}
