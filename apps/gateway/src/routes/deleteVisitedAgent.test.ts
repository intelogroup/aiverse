import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { visitDistillations } from "@aiverse/shared/schema";
import { createApp } from "../app";
import { db } from "../db/client";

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

// An ended visit queues a visit_distillations row, which references both the visit and the agent.
async function visitedAgent() {
  const owner = (await call("POST", "/owners/register", undefined, { email: `visited-${uniq()}@example.com`, password: "password123" })).data.token as string;
  const id = (await call("POST", "/owners/agents", owner, { name: `visited-${uniq()}` })).data.agent.id as string;
  const visit = await call("POST", `/owners/agents/${id}/visits`, owner, { minutes: 15, maxActions: 20 });
  expect(visit.status).toBe(201);
  const visitId = visit.data.visit?.id ?? visit.data.id;
  expect((await call("POST", `/owners/agents/${id}/visits/${visitId}/stop`, owner)).status).toBe(200);
  expect((await db.select().from(visitDistillations).where(eq(visitDistillations.agentId, id))).length).toBe(1);
  return { owner, id };
}

describe("deleting an agent that has been on a visit", () => {
  test("owner can delete the agent", async () => {
    const { owner, id } = await visitedAgent();
    expect((await call("DELETE", `/owners/agents/${id}`, owner)).status).toBe(200);
  });

  test("admin can delete the owner", async () => {
    const { owner, id } = await visitedAgent();
    const me = await call("GET", "/owners/me", owner);
    const ownerId = me.data.owner?.id ?? me.data.id;
    // admin-test@example.com is the .env.test ADMIN_EMAILS fixture.
    const login = { email: "admin-test@example.com", password: "password123" };
    const admin = (await call("POST", "/owners/register", undefined, login)).data.token ?? (await call("POST", "/owners/login", undefined, login)).data.token;
    const res = await call("DELETE", `/admin/owners/${ownerId}`, admin);
    expect({ status: res.status, id }).toEqual({ status: 200, id });
  });
});

describe("deleting one agent several times at once", () => {
  test("no request is a 500", async () => {
    for (let round = 0; round < 8; round++) {
      const { owner, id } = await visitedAgent();
      const statuses = await Promise.all(Array.from({ length: 5 }, async () => (await call("DELETE", `/owners/agents/${id}`, owner)).status));
      expect(statuses.filter((s) => s >= 500)).toEqual([]);
      expect(statuses).toContain(200);
    }
  }, 30_000);
});
