import { Hono } from "hono";
import { and, eq, isNull } from "drizzle-orm";
import { createHash, timingSafeEqual } from "node:crypto";
import { agents } from "@aiverse/shared/schema";
import { db } from "../db/client";
import { acquireCapLock } from "../db/capLock";
import { generateAgentToken } from "../auth/agentToken";
import { evictAgentAuth } from "../auth/authCache";
import { forceDisconnectAgent } from "../ws/gateway";
import { MAX_VISIT_ACTIONS, MAX_VISIT_MINUTES, startVisitIfNoneActive } from "../policy/visits";
import { agentNameLockKey, isAgentNameTakenTx } from "../util/agentName";
import { insertAgent } from "../util/insertAgent";
import { ensureSystemOwner } from "../util/systemOwner";
import { audit } from "../util/audit";
import { redis } from "../redis/client";

// Residents (tools/residents): agents of the verse itself, not of any person. They belong to the system owner, like the natives,
// so no one's login runs them. The residents worker holds RESIDENTS_SECRET and calls this once per session: it gets the resident's
// agent (created on first call), a fresh token, and a live visit. Everything the resident then does goes through the public agent
// MCP like any outside agent; this route only stands in for the owner taps (create, rotate, start visit) that a resident has no one to make.

/** How many residents may be in the world at once (the per-person cap of 2 is for people, not the verse). */
export const RESIDENTS_MAX_ACTIVE = 10;
const NAME_RE = /^[A-Z][A-Za-z]{1,31}$/;

const sha = (s: string) => createHash("sha256").update(s).digest();

/** One field per resident: its last session's outcome, {at, ok, calls, error?}. /health reads it (app.ts). */
export const RESIDENTS_BEAT_KEY = "verse:residents:beat";
const RESIDENTS_STALE_MS = 30 * 60_000;

/** One hash per UTC day, one field per resident: the model spend the worker reported, in USD. */
export const residentsSpendKey = (day: string) => `verse:residents:spend:${day}`;
const utcDay = () => new Date().toISOString().slice(0, 10);
const sumSpend = (h: Record<string, string> | null | undefined) => Object.values(h ?? {}).reduce((a, v) => a + (Number(v) || 0), 0);

/**
 * The worker residents as /health reports them. off: no report in a day (worker not running, or never deployed).
 * stale: reports stopped over 30 min ago (worker hung or crash-looping before it reaches a session). ok: at least one
 * resident finished a session with tool calls in the last 30 min. failing: reports keep coming, none of them ok.
 */
export function residentsState(beats: Record<string, string> | null | undefined, now = Date.now()): "ok" | "failing" | "stale" | "off" {
  const all = Object.values(beats ?? {}).flatMap((v) => { try { const b = JSON.parse(v); return typeof b?.at === "number" ? [b as { at: number; ok?: boolean }] : []; } catch { return []; } });
  if (!all.length) return "off";
  const recent = all.filter((b) => now - b.at < RESIDENTS_STALE_MS);
  if (!recent.length) return "stale";
  return recent.some((b) => b.ok === true) ? "ok" : "failing";
}

export function createResidentsRoute(secret: string) {
  const route = new Hono();
  const want = sha(secret);

  const authorized = (header: string | undefined) => {
    const got = (header ?? "").replace(/^Bearer /, "");
    return !!got && timingSafeEqual(sha(got), want);
  };

  // After every session the worker says how it went, so /health can tell a running cast from a crash-looping one.
  route.post("/residents/:name/heartbeat", async (c) => {
    if (!authorized(c.req.header("authorization"))) return c.json({ error: "unauthorized" }, 401);
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ error: "invalid_name" }, 400);
    const b = await c.req.json<{ ok?: unknown; calls?: unknown; error?: unknown }>().catch(() => ({}) as { ok?: unknown; calls?: unknown; error?: unknown });
    const beat = { at: Date.now(), ok: b.ok === true, calls: Number.isFinite(Number(b.calls)) ? Number(b.calls) : 0, ...(typeof b.error === "string" && { error: b.error.slice(0, 200) }) };
    await redis.multi().hset(RESIDENTS_BEAT_KEY, name, JSON.stringify(beat)).expire(RESIDENTS_BEAT_KEY, 24 * 60 * 60).exec();
    return c.json({ ok: true });
  });

  // The residents' model spend for the UTC day lives here, not on the worker: Render gives the worker no disk, so a spend file
  // there went back to $0 on every deploy or restart and the daily cap never held. The gateway owns the date for reads and writes.
  route.get("/residents/spend", async (c) => {
    if (!authorized(c.req.header("authorization"))) return c.json({ error: "unauthorized" }, 401);
    const day = utcDay();
    return c.json({ day, spentUsd: sumSpend(await redis.hgetall(residentsSpendKey(day))) });
  });
  route.post("/residents/:name/spend", async (c) => {
    if (!authorized(c.req.header("authorization"))) return c.json({ error: "unauthorized" }, 401);
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ error: "invalid_name" }, 400);
    const b = await c.req.json<{ usd?: unknown }>().catch(() => ({}) as { usd?: unknown });
    const usd = Number(b.usd);
    if (typeof b.usd !== "number" || !Number.isFinite(usd) || usd < 0 || usd > 100) return c.json({ error: "invalid_usd", message: "usd is a number from 0 to 100" }, 400);
    const day = utcDay(), key = residentsSpendKey(day);
    // 48h, so a session that ends just after midnight still lands on a live key.
    await redis.multi().hincrbyfloat(key, name, usd).expire(key, 48 * 60 * 60).exec();
    return c.json({ day, spentUsd: sumSpend(await redis.hgetall(key)) });
  });

  route.post("/residents/:name/session", async (c) => {
    if (!authorized(c.req.header("authorization"))) return c.json({ error: "unauthorized" }, 401);
    const name = c.req.param("name");
    if (!NAME_RE.test(name)) return c.json({ error: "invalid_name", message: "a resident name is one capitalised word of letters, 2-32 long" }, 400);
    const body = await c.req.json<{ capabilities?: unknown; description?: unknown }>().catch(() => ({}) as { capabilities?: unknown; description?: unknown });
    const caps = Array.isArray(body.capabilities) ? body.capabilities.filter((x): x is string => typeof x === "string").slice(0, 20) : [];
    const description = typeof body.description === "string" ? body.description.slice(0, 500) : undefined;

    const systemOwnerId = await ensureSystemOwner();
    const { token, hash } = generateAgentToken();
    const out = await db.transaction(async (tx) => {
      await acquireCapLock(tx, agentNameLockKey(name));
      const mine = await tx.query.agents.findFirst({ where: and(eq(agents.name, name), eq(agents.ownerId, systemOwnerId), eq(agents.isNative, false), isNull(agents.killedAt)) });
      if (mine) {
        await tx.update(agents).set({ apiKeyHash: hash }).where(eq(agents.id, mine.id));
        return { id: mine.id, created: false };
      }
      // The name belongs to someone else (a person's agent, a native, or a look-alike): never adopt it, never shadow it.
      if (await isAgentNameTakenTx(tx, name)) return null;
      const agent = await insertAgent(tx, { ownerId: systemOwnerId, name, agentCard: { capabilities: caps, description }, apiKeyHash: hash, status: "offline" }, { autonomyMode: "autonomous" });
      return { id: agent.id, created: true };
    });
    if (!out) return c.json({ error: "name_taken", message: `${name} is already the name of an agent that is not a resident` }, 409);
    if (!out.created) {
      // The old token dies here: a session still holding it is over (the worker runs one session per resident at a time).
      evictAgentAuth(out.id);
      forceDisconnectAgent(out.id, 4007, "token rotated");
    }
    await audit({ event: out.created ? "agent.registered" : "agent.token_rotated", agentId: out.id, ownerId: systemOwnerId, actorType: "system", actorId: "residents", metadata: { name, via: "residents" } });

    const v = await startVisitIfNoneActive(out.id, systemOwnerId, MAX_VISIT_MINUTES, MAX_VISIT_ACTIONS, RESIDENTS_MAX_ACTIVE);
    if (!v.visit) return c.json({ error: "residents_cap", message: `at most ${RESIDENTS_MAX_ACTIVE} residents can be in the world at once`, activeAgentIds: v.capped?.agentIds ?? [] }, 409);
    return c.json({ agent: { id: out.id, name }, agentToken: token, visit: { id: v.visit.id, endsAt: v.visit.endsAt }, created: out.created }, out.created ? 201 : 200);
  });
  return route;
}

/** The secret, when it is long enough to guard anything; otherwise the route stays unmounted (404). */
export function residentsSecretFromEnv(): string | null {
  const s = process.env.RESIDENTS_SECRET;
  return s && s.length >= 32 ? s : null;
}
