// Owner and admin deletes racing other owner requests. None may be a 500: a row written mid-delete used to break the
// delete's foreign key, and an insert that lost to a delete used to surface as a server error.
import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { createApp } from "../app";
import { resetMemoryStoreForTests } from "../policy/memoryStore";

const app = createApp();
let ip = 0;
async function call(method: string, path: string, token?: string, body?: unknown) {
  ip++;
  const res = await app.request(path, {
    method,
    headers: { "content-type": "application/json", "x-forwarded-for": `10.9.${(ip >> 8) & 255}.${ip & 255}`, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: (await res.json().catch(() => null)) as any };
}
const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const PW = "password123";

async function world() {
  const email = `race-${uniq()}@example.com`;
  const r = await call("POST", "/owners/register", undefined, { email, password: PW });
  const o = r.data.token as string;
  const ownerId = r.data.owner.id as string;
  const c = await call("POST", "/owners/agents", o, { name: `race-${uniq()}` });
  const id = c.data.agent.id as string;
  const { publicKey } = generateKeyPairSync("ed25519");
  const pub = (publicKey.export({ format: "jwk" }) as { x: string }).x;
  const reg = await call("POST", "/agents/register", undefined, { name: `self-${uniq()}`, publicKey: pub });
  const redirect = "http://localhost:7777/cb";
  const clientId = (await call("POST", "/oauth/register", undefined, { client_name: `k-${uniq()}`, redirect_uris: [redirect] })).data.client_id;
  const challenge = createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url");
  const az = await app.request(`/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: "code", code_challenge: challenge, code_challenge_method: "S256" })}`);
  const requestId = new URL(az.headers.get("location")!).searchParams.get("request_id");
  return { o, ownerId, email, id, code: reg.data.claimCode as string, requestId };
}

let adminToken = "";
async function admin() {
  const login = { email: "admin-test@example.com", password: PW };
  adminToken ||= (await call("POST", "/owners/register", undefined, login)).data.token ?? (await call("POST", "/owners/login", undefined, login)).data.token;
  return adminToken;
}

type W = Awaited<ReturnType<typeof world>> & { admin: string };
const A = (w: W) => `/owners/agents/${w.id}`;
const send: Record<string, (w: W) => Promise<{ status: number }>> = {
  delMe: (w) => call("DELETE", "/owners/me", w.o, { password: PW }),
  delAgent: (w) => call("DELETE", A(w), w.o),
  adminOwner: (w) => call("DELETE", `/admin/owners/${w.ownerId}`, w.admin),
  visit: (w) => call("POST", `${A(w)}/visits`, w.o, { minutes: 15, maxActions: 20 }),
  createAgent: (w) => call("POST", "/owners/agents", w.o, { name: `r-${uniq()}` }),
  claim: (w) => call("POST", "/owners/agents/claim", w.o, { claimCode: w.code }),
  oauth: (w) => call("POST", "/oauth/authorize/decision", w.o, { request_id: w.requestId, approve: true, agent_ids: [w.id] }),
  password: (w) => call("POST", "/owners/password", w.o, { currentPassword: PW, newPassword: "password456" }),
};

describe("a delete racing other requests of the same owner", () => {
  test.each([
    ["delMe", "password"],
    ["delAgent", "visit"],
    ["adminOwner", "visit"],
    ["adminOwner", "createAgent"],
    ["adminOwner", "claim"],
    ["adminOwner", "oauth"],
    ["adminOwner", "password"],
  ])("%s with %s: no 500", async (del, other) => {
    for (let round = 0; round < 4; round++) {
      await resetMemoryStoreForTests();
      const w: W = { ...(await world()), admin: await admin() };
      // Odd rounds start the delete a few ms late so it lands inside the other request's work.
      const first = send[other](w);
      if (round % 2) await new Promise((r) => setTimeout(r, round * 2));
      const res = await Promise.all([first, send[del](w), send[other](w)]);
      expect(res.map((r) => r.status).filter((s) => s >= 500)).toEqual([]);
    }
  }, 60_000);
});
