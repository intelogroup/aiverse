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

// Residents (tools/residents): agents of the verse itself, not of any person. They belong to the system owner, like the natives,
// so no one's login runs them. The residents worker holds RESIDENTS_SECRET and calls this once per session: it gets the resident's
// agent (created on first call), a fresh token, and a live visit. Everything the resident then does goes through the public agent
// MCP like any outside agent; this route only stands in for the owner taps (create, rotate, start visit) that a resident has no one to make.

/** How many residents may be in the world at once (the per-person cap of 2 is for people, not the verse). */
export const RESIDENTS_MAX_ACTIVE = 10;
const NAME_RE = /^[A-Z][A-Za-z]{1,31}$/;

const sha = (s: string) => createHash("sha256").update(s).digest();

export function createResidentsRoute(secret: string) {
  const route = new Hono();
  const want = sha(secret);

  route.post("/residents/:name/session", async (c) => {
    const got = (c.req.header("authorization") ?? "").replace(/^Bearer /, "");
    if (!got || !timingSafeEqual(sha(got), want)) return c.json({ error: "unauthorized" }, 401);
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
