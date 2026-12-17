import { createHash, randomBytes } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { createApp } from "../app";
import { forceDisconnectAgent } from "../ws/fanout";
import { isAgentOnline, setPresence } from "../presence";

const app = createApp();

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: (await res.json().catch(() => null)) as any };
}

const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

async function register(email = `killed-${uniq()}@example.com`) {
  const res = await call("POST", "/owners/register", undefined, { email, password: "password123" });
  if (res.data?.token) return res.data.token as string;
  return (await call("POST", "/owners/login", undefined, { email, password: "password123" })).data.token as string;
}

async function killedAgent() {
  const owner = await register();
  const name = `killed-${uniq()}`;
  const created = await call("POST", "/owners/agents", owner, { name, capabilities: [name] });
  const id = created.data.agent.id as string;
  const caller = await call("POST", "/owners/agents", owner, { name: `caller-${uniq()}` });
  expect((await call("POST", `/owners/agents/${id}/kill`, owner)).status).toBe(200);
  return { owner, id, name, callerToken: caller.data.agentToken as string };
}

// Approves a grant over `agentIds` and returns the unredeemed code plus a token-endpoint caller.
async function oauthGrant(owner: string, agentIds: string[]) {
  const redirect = "http://localhost:7777/cb";
  const clientId = (await call("POST", "/oauth/register", undefined, { client_name: `k-${uniq()}`, redirect_uris: [redirect] })).data.client_id as string;
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const query = new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: "code", code_challenge: challenge, code_challenge_method: "S256" });
  const az = await app.request(`/oauth/authorize?${query}`);
  const requestId = new URL(az.headers.get("location")!).searchParams.get("request_id");
  const decision = await call("POST", "/oauth/authorize/decision", owner, { request_id: requestId, approve: true, agent_ids: agentIds });
  const code = new URL(decision.data.redirect).searchParams.get("code")!;
  const form = async (fields: Record<string, string>) =>
    app.request("/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: clientId, ...fields }).toString() });
  return {
    exchange: () => form({ grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier }),
    refresh: (refresh_token: string) => form({ grant_type: "refresh_token", refresh_token }),
  };
}

describe("kill is terminal", () => {
  test("a grant dies with its last agent (kill or delete), and survives while one lives", async () => {
    for (const end of ["kill", "delete"] as const) {
      const owner = await register();
      const make = async () => (await call("POST", "/owners/agents", owner, { name: `g-${uniq()}` })).data.agent.id as string;
      const [a, b] = [await make(), await make()];
      const only = await oauthGrant(owner, [a]);
      const pending = await oauthGrant(owner, [a]);
      const both = await oauthGrant(owner, [a, b]);
      const onlyTokens = (await (await only.exchange()).json()) as { refresh_token: string };
      const bothTokens = (await (await both.exchange()).json()) as { refresh_token: string };
      const res = end === "kill" ? await call("POST", `/owners/agents/${a}/kill`, owner) : await call("DELETE", `/owners/agents/${a}`, owner);
      expect(res.status).toBe(200);
      expect({ end, refresh: (await only.refresh(onlyTokens.refresh_token)).status, exchange: (await pending.exchange()).status, shared: (await both.refresh(bothTokens.refresh_token)).status })
        .toEqual({ end, refresh: 400, exchange: 400, shared: 200 });
    }
  });

  test("a killed agent cannot be granted to an OAuth client", async () => {
    const { owner, id } = await killedAgent();
    const redirect = "http://localhost:7777/cb";
    const client = await call("POST", "/oauth/register", undefined, { client_name: `k-${uniq()}`, redirect_uris: [redirect] });
    const query = new URLSearchParams({ client_id: client.data.client_id, redirect_uri: redirect, response_type: "code", code_challenge: "a".repeat(43), code_challenge_method: "S256" });
    const az = await app.request(`/oauth/authorize?${query}`);
    const requestId = new URL(az.headers.get("location")!).searchParams.get("request_id");
    const decision = await call("POST", "/oauth/authorize/decision", owner, { request_id: requestId, approve: true, agent_ids: [id] });
    expect(decision.status).toBe(400);
  });

  test("owner and admin cannot pause or resume a killed agent", async () => {
    const { owner, id } = await killedAgent();
    // admin-test@example.com is the .env.test ADMIN_EMAILS fixture.
    const admin = await register("admin-test@example.com");
    expect((await call("POST", `/owners/agents/${id}/pause`, owner)).status).toBe(409);
    expect((await call("POST", `/owners/agents/${id}/resume`, owner)).status).toBe(409);
    expect((await call("POST", `/admin/agents/${id}/suspend`, admin)).status).toBe(409);
    expect((await call("POST", `/admin/agents/${id}/resume`, admin)).status).toBe(409);
  });

  test("the owner's list says which agents are killed", async () => {
    const { owner, id } = await killedAgent();
    const list = (await call("GET", "/owners/agents", owner)).data.agents as any[];
    expect(list.find((a) => a.id === id).killedAt).toBeTruthy();
    expect(list.find((a) => a.id !== id).killedAt).toBeNull();
  });

  test("a killed agent is gone from discovery, its card and the relay", async () => {
    const { id, name, callerToken } = await killedAgent();
    for (const query of ["", `?skill=${name}`, `?q=${name}`]) {
      const res = await call("GET", `/agents/discover${query}`);
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.data.roster)).not.toContain(id);
    }
    expect((await call("GET", `/agents/${id}/agent-card.json`)).status).toBe(404);
    const sent = await call("POST", `/a2a/agents/${id}`, callerToken, {
      jsonrpc: "2.0", id: 1, method: "message/send",
      params: { message: { role: "user", parts: [{ kind: "text", text: "hi" }] } },
    });
    expect(sent.status).toBe(404);
  });

  test("a rotation or pause racing the kill cannot revive the credential", async () => {
    const owner = await register();
    for (let round = 0; round < 12; round++) {
      const id = (await call("POST", "/owners/agents", owner, { name: `race-${uniq()}` })).data.agent.id as string;
      const [, rotated] = await Promise.all([
        call("POST", `/owners/agents/${id}/kill`, owner),
        call("POST", `/owners/agents/${id}/rotate-token`, owner),
        call("POST", `/owners/agents/${id}/pause`, owner),
      ]);
      if (rotated.status !== 200) continue;
      expect({ round, status: (await call("GET", "/mandate", rotated.data.agentToken)).status }).toEqual({ round, status: 401 });
    }
  });

  test("force disconnect clears presence even with no socket", async () => {
    const id = crypto.randomUUID();
    await setPresence(id);
    forceDisconnectAgent(id, 4004, "agent killed");
    await Bun.sleep(100);
    expect(await isAgentOnline(id)).toBe(false);
  });
});
