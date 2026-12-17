import { describe, expect, test } from "bun:test";
import { createApp } from "../app";

const app = createApp();

async function send(method: string, path: string, raw: string, token?: string) {
  const res = await app.request(path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: raw,
  });
  return { status: res.status, data: (await res.json().catch(() => null)) as any };
}

const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

async function ownerWithAgent() {
  const reg = await send("POST", "/owners/register", JSON.stringify({ email: `input-${uniq()}@example.com`, password: "password123" }));
  const token = reg.data.token as string;
  const created = await send("POST", "/owners/agents", JSON.stringify({ name: `input-${uniq()}` }), token);
  return { token, agentId: created.data.agent.id as string };
}

describe("hostile request bodies are client errors, never 500", () => {
  test("a literal JSON null body is 400", async () => {
    const { token, agentId } = await ownerWithAgent();
    const calls: Array<[string, string, string?]> = [
      ["POST", "/owners/register"],
      ["POST", "/owners/login"],
      ["POST", "/owners/password-reset/request"],
      ["PATCH", "/owners/me", token],
      ["DELETE", "/owners/me", token],
      ["POST", "/owners/agents", token],
      ["PATCH", `/owners/agents/${agentId}/policy`, token],
    ];
    for (const [method, path, auth] of calls) {
      expect({ path, status: (await send(method, path, " null ", auth)).status }).toEqual({ path, status: 400 });
    }
  });

  test("non-string one-time tokens are 400", async () => {
    for (const path of ["/owners/verify-email", "/owners/password-reset/confirm"]) {
      const res = await send("POST", path, JSON.stringify({ token: { a: 1 }, newPassword: "password123" }));
      expect(res.status).toBe(400);
    }
  });

  test("register rejects a string that is not an email address", async () => {
    for (const email of [`not-an-email-${uniq()}`, `a b-${uniq()}@x.test`, `@${uniq()}`]) {
      const res = await send("POST", "/owners/register", JSON.stringify({ email, password: "password123" }));
      expect(res.status).toBe(400);
    }
  });

  test("a NUL byte in a path or field is 400", async () => {
    const { token, agentId } = await ownerWithAgent();
    expect((await send("POST", "/owners/agents/%00/pause", "{}", token)).status).toBe(400);
    expect((await send("PATCH", `/owners/agents/${agentId}/profile`, JSON.stringify({ personalityPrompt: "a\u0000b" }), token)).status).not.toBe(500);
    expect((await send("POST", "/owners/agents", JSON.stringify({ name: `nul-${uniq()}`, description: "a\u0000b", capabilities: ["c\u0000"] }), token)).status).toBe(400);
    expect((await send("POST", "/owners/login", JSON.stringify({ email: "a\u0000@example.com", password: "password123" }))).status).toBe(400);
  });

  test("an empty policy patch is 400", async () => {
    const { token, agentId } = await ownerWithAgent();
    expect((await send("PATCH", `/owners/agents/${agentId}/policy`, "{}", token)).status).toBe(400);
  });

  test("a non-string agentId on challenge/verify is 400", async () => {
    for (const path of ["/auth/challenge", "/auth/verify"]) {
      for (const agentId of [true, 7, {}, ["x"]]) {
        expect({ path, status: (await send("POST", path, JSON.stringify({ agentId, signature: "x" }))).status }).toEqual({ path, status: 400 });
      }
    }
  });
});

describe("hostile query values are client errors, never 500", () => {
  test("pagination past bigint range is 400", async () => {
    for (const query of ["offset=99999999999999999999", "limit=1e309", "offset=1e20"]) {
      expect({ query, status: (await app.request(`/topics/anything/messages?${query}`)).status }).toEqual({ query, status: 400 });
    }
  });
});
