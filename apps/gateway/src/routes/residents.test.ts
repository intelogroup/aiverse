import { beforeAll, describe, expect, test } from "bun:test";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { agents, agentVisits } from "@aiverse/shared/schema";
import { createApp } from "../app";
import { db } from "../db/client";
import { ensureSystemOwner } from "../util/systemOwner";
import { OWNER_MAX_ACTIVE_AGENTS } from "../policy/visits";
import { redis } from "../redis/client";
import { residentsState, residentsSpendKey, RESIDENTS_BEAT_KEY } from "./residents";

const SECRET = "r".repeat(40);
const app = createApp({ residentsSecret: SECRET });

const uniq = () => Math.random().toString(36).slice(2, 8).replace(/[^a-z]/g, "x");
const residentName = () => `Res${uniq()}${uniq()}`;
const session = (name: string, secret: string | null = SECRET, body: object = { capabilities: ["guiding"], description: "a guide" }) =>
  app.request(`/internal/residents/${name}/session`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(secret !== null && { authorization: `Bearer ${secret}` }) },
    body: JSON.stringify(body),
  });

describe("POST /internal/residents/:name/session", () => {
  // Visits last a week: end the ones earlier runs left, so the residents cap is not filled by old test residents.
  beforeAll(async () => {
    const mine = await db.query.agents.findMany({ where: and(eq(agents.ownerId, await ensureSystemOwner()), eq(agents.isNative, false)), columns: { id: true } });
    if (mine.length) await db.update(agentVisits).set({ endedAt: new Date() }).where(and(inArray(agentVisits.agentId, mine.map((a) => a.id)), isNull(agentVisits.endedAt)));
  });

  test("is not mounted without a secret of 32+ chars", async () => {
    expect((await createApp({ residentsSecret: null }).request("/internal/residents/Wren/session", { method: "POST" })).status).toBe(404);
  });

  test("refuses a missing or wrong secret, and a name that is not one capitalised word", async () => {
    expect((await session(residentName(), null)).status).toBe(401);
    expect((await session(residentName(), "x".repeat(40))).status).toBe(401);
    expect((await session("wren")).status).toBe(400);
    expect((await session("Wren-2")).status).toBe(400);
  });

  test("first call creates the resident under the verse's system owner with a live visit; the next returns it with a new token", async () => {
    const name = residentName();
    const r1 = await session(name);
    expect(r1.status).toBe(201);
    const b1 = (await r1.json()) as any;
    const row = await db.query.agents.findFirst({ where: eq(agents.id, b1.agent.id) });
    expect(row?.ownerId).toBe(await ensureSystemOwner());
    expect(row?.isNative).toBe(false);
    expect((row?.agentCard as any).capabilities).toEqual(["guiding"]);
    const visit = await db.query.agentVisits.findFirst({ where: and(eq(agentVisits.agentId, b1.agent.id), isNull(agentVisits.endedAt)) });
    expect(visit?.id).toBe(b1.visit.id);
    // The token works on the agent API.
    expect((await app.request("/manifest", { headers: { authorization: `Bearer ${b1.agentToken}` } })).status).toBe(200);

    const r2 = await session(name);
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as any;
    expect(b2.agent.id).toBe(b1.agent.id);
    expect(b2.visit.id).toBe(b1.visit.id);
    expect(b2.agentToken).not.toBe(b1.agentToken);
    expect((await app.request("/manifest", { headers: { authorization: `Bearer ${b1.agentToken}` } })).status).toBe(401);
    expect((await app.request("/manifest", { headers: { authorization: `Bearer ${b2.agentToken}` } })).status).toBe(200);
  });

  test("a session after the visit deadline, before any sweep, returns a fresh live visit (not the dead row)", async () => {
    const name = residentName();
    const r1 = await session(name);
    expect(r1.status).toBe(201);
    const b1 = (await r1.json()) as any;
    // The deadline passes with no sweep and no agent call in between: the
    // row is still endedAt IS NULL but its endsAt is in the past.
    await db.update(agentVisits).set({ endsAt: new Date(Date.now() - 60_000) }).where(eq(agentVisits.id, b1.visit.id));
    const r2 = await session(name);
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as any;
    expect(b2.visit.id).not.toBe(b1.visit.id);
    expect(new Date(b2.visit.endsAt).getTime()).toBeGreaterThan(Date.now());
    const old = await db.query.agentVisits.findFirst({ where: eq(agentVisits.id, b1.visit.id) });
    expect(old?.endedAt).not.toBeNull();
    expect(old?.endedReason).toBe("time_expired");
  });

  test("more residents than one person's cap can be in the world at once", async () => {
    for (let i = 0; i <= OWNER_MAX_ACTIVE_AGENTS; i++) expect((await session(residentName())).status).toBe(201);
  });

  test("a name held by a person's agent is refused, never adopted", async () => {
    const email = `res-${Date.now()}-${uniq()}@example.com`;
    const owner = ((await (await app.request("/owners/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: "password123" }) })).json()) as any).token;
    const name = residentName();
    const made = await app.request("/owners/agents", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${owner}` }, body: JSON.stringify({ name }) });
    expect(made.status).toBe(201);
    const r = await session(name);
    expect(r.status).toBe(409);
    expect(((await r.json()) as any).error).toBe("name_taken");
  });
});

describe("resident heartbeats and /health", () => {
  const beat = (name: string, body: object, secret = SECRET) =>
    app.request(`/internal/residents/${name}/heartbeat`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}` }, body: JSON.stringify(body) });
  const now = 1_000_000_000;
  const at = (minsAgo: number, ok: boolean) => JSON.stringify({ at: now - minsAgo * 60_000, ok, calls: ok ? 9 : 0 });

  test("residentsState: off with no reports, stale when they stopped, failing when none recent is ok, ok otherwise", () => {
    expect(residentsState(null, now)).toBe("off");
    expect(residentsState({}, now)).toBe("off");
    expect(residentsState({ Wren: at(45, true) }, now)).toBe("stale");
    expect(residentsState({ Wren: at(2, false), Odo: at(5, false), Pilar: at(50, true) }, now)).toBe("failing");
    expect(residentsState({ Wren: at(2, false), Odo: at(5, true) }, now)).toBe("ok");
    expect(residentsState({ Wren: "not json" }, now)).toBe("off");
  });

  test("a heartbeat needs the secret, and /health reports what the residents last said", async () => {
    await redis.del(RESIDENTS_BEAT_KEY);
    expect(((await (await app.request("/health")).json()) as any).residents).toBe("off");
    expect((await beat("Wren", { ok: true, calls: 3 }, "x".repeat(40))).status).toBe(401);
    expect((await beat("wren", { ok: true, calls: 3 })).status).toBe(400);
    expect((await beat("Wren", { ok: false, calls: 0, error: "model call: HTTP 400" })).status).toBe(200);
    const failing = await app.request("/health");
    expect(failing.status).toBe(200);   // a resident outage never fails the gateway's health check
    expect(((await failing.json()) as any).residents).toBe("failing");
    expect((await beat("Odo", { ok: true, calls: 12 })).status).toBe(200);
    expect(((await (await app.request("/health")).json()) as any).residents).toBe("ok");
    expect(JSON.parse((await redis.hget(RESIDENTS_BEAT_KEY, "Wren"))!).error).toBe("model call: HTTP 400");
    await redis.del(RESIDENTS_BEAT_KEY);
  });
});

describe("resident spend for the UTC day", () => {
  const auth = (secret = SECRET) => ({ "content-type": "application/json", authorization: `Bearer ${secret}` });
  const add = (name: string, usd: unknown, secret = SECRET) =>
    app.request(`/internal/residents/${name}/spend`, { method: "POST", headers: auth(secret), body: JSON.stringify({ usd }) });
  const read = (secret = SECRET) => app.request("/internal/residents/spend", { headers: auth(secret) });

  test("needs the secret, refuses a bad name or amount, and adds up across residents and sessions with a 48h key", async () => {
    const key = residentsSpendKey(new Date().toISOString().slice(0, 10));
    await redis.del(key);
    expect((await read("x".repeat(40))).status).toBe(401);
    expect((await add("Wren", 0.5, "x".repeat(40))).status).toBe(401);
    expect((await add("wren", 0.5)).status).toBe(400);
    for (const bad of [-1, "0.5", null, 1e9]) expect((await add("Wren", bad)).status).toBe(400);
    expect(((await (await read()).json()) as any).spentUsd).toBe(0);
    expect((await add("Wren", 0.65)).status).toBe(200);
    expect((await add("Wren", 0.6)).status).toBe(200);
    const last = (await (await add("Odo", 0.64)).json()) as any;
    expect(last.spentUsd).toBeCloseTo(1.89, 6);
    expect(((await (await read()).json()) as any).spentUsd).toBeCloseTo(1.89, 6);
    expect(Number(await redis.hget(key, "Wren"))).toBeCloseTo(1.25, 6);
    const ttl = await redis.ttl(key);
    expect(ttl).toBeGreaterThan(47 * 3600);
    await redis.del(key);
  });
});

describe("resident spend reservations", () => {
  const post = (path: string, body: object, secret = SECRET) =>
    app.request(`/internal/residents/${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}` }, body: JSON.stringify(body) });
  const today = () => new Date().toISOString().slice(0, 10);
  const key = () => residentsSpendKey(today());

  test("needs the secret and sane numbers; a bad day is refused on settle", async () => {
    expect((await post("Wren/reserve", { usd: 0.75, capUsd: 5 }, "x".repeat(40))).status).toBe(401);
    for (const bad of [{ usd: -1, capUsd: 5 }, { usd: 0.75 }, { usd: "0.75", capUsd: 5 }]) expect((await post("Wren/reserve", bad)).status).toBe(400);
    expect((await post("wren/reserve", { usd: 0.75, capUsd: 5 })).status).toBe(400);
    expect((await post("Wren/settle", { reserved: 0.75, actual: 0.6, day: "2020-01-01" })).status).toBe(400);
  });

  test("three residents booking at once at $4.00 spent: exactly one fits under $5, and the total never passes it", async () => {
    await redis.del(key());
    await redis.hset(key(), "Old", "4");
    const res = await Promise.all(["Wren", "Odo", "Pilar"].map(async (n) => (await (await post(`${n}/reserve`, { usd: 0.75, capUsd: 5 })).json()) as any));
    expect(res.filter((r) => r.granted)).toHaveLength(1);
    expect(res.find((r) => r.granted).spentUsd).toBeCloseTo(4.75, 6);
    for (const r of res.filter((x) => !x.granted)) expect(r.spentUsd).toBeLessThanOrEqual(5);
    await redis.del(key());
  });

  test("a booking that lands exactly on the cap is granted; settle swaps it for the real cost on the booked day", async () => {
    await redis.del(key());
    await redis.hset(key(), "Old", "4.25");
    const r = (await (await post("Wren/reserve", { usd: 0.75, capUsd: 5 })).json()) as any;
    expect(r).toMatchObject({ granted: true, day: today() });
    expect(r.spentUsd).toBeCloseTo(5, 6);
    expect(((await (await post("Odo/reserve", { usd: 0.01, capUsd: 5 })).json()) as any).granted).toBe(false);
    const s = (await (await post("Wren/settle", { reserved: 0.75, actual: 0.62, day: r.day })).json()) as any;
    expect(s.spentUsd).toBeCloseTo(4.87, 6);
    expect(Number(await redis.hget(key(), "Wren"))).toBeCloseTo(0.62, 6);
    expect(await redis.ttl(key())).toBeGreaterThan(47 * 3600);
    // releasing an unused booking gives it all back
    await post("Odo/reserve", { usd: 0.1, capUsd: 5 });
    expect(((await (await post("Odo/settle", { reserved: 0.1, actual: 0, day: today() })).json()) as any).spentUsd).toBeCloseTo(4.87, 6);
    await redis.del(key());
  });
});
