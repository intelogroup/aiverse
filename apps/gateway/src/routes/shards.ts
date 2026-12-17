import { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import { agents, playerShard } from "@aiverse/shared/schema";
import { db } from "../db/client";
import { ownerAuth } from "../middleware/ownerAuth";
import { isAgentBody } from "@aiverse/world-sim/bodies";
import { getActiveVisit } from "../policy/visits";
import { humanDrives, markTakeover } from "../policy/takeover";
import { joinShard } from "../world/shardDirectory";

// Matchmaker (docs/SHARD-DESIGN.md). Mounted only when AIVERSE_SHARDS_MODE=1; nothing registers shard hosts yet.
export const shardsRoute = new Hono<{ Variables: { ownerId: string } }>();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

shardsRoute.post("/shards/join", ownerAuth, async (c) => {
  const ownerId = c.get("ownerId");
  const body = await c.req.json<{ agentId?: unknown; forceNew?: unknown; takeover?: unknown }>().catch(() => null);
  if (!body || typeof body.agentId !== "string" || !UUID.test(body.agentId)) return c.json({ error: "agentId required" }, 400);
  const [agent] = await db.select({ id: agents.id, killedAt: agents.killedAt, name: agents.name, body: agents.body }).from(agents)
    .where(and(eq(agents.id, body.agentId), eq(agents.ownerId, ownerId))).limit(1);
  if (!agent) return c.json({ error: "not found" }, 404);
  if (agent.killedAt) return c.json({ error: "body retired" }, 409);
  // An agent is driving this body (live visit): the owner must take over on purpose; a seat they already hold is a rejoin, not a takeover.
  const driving = !!(await getActiveVisit(agent.id));
  if (driving && body.takeover !== true && !(await humanDrives(agent.id))) return c.json({ status: "agent_driving", agentId: agent.id }, 409);
  const [last] = await db.select({ shardId: playerShard.shardId }).from(playerShard).where(eq(playerShard.agentId, agent.id)).limit(1);
  const r = await joinShard({ agentId: agent.id, ownerId, lastShard: last?.shardId ?? null, forceNew: body.forceNew === true,
    // The ticket, not the client, decides the skin and the speaker name. A saved figure that is no longer pickable falls back to the default (as POST /body does).
    ...(isAgentBody(agent.body) ? { figure: agent.body } : {}), name: agent.name });
  if (r.status === "joined") {
    if (driving) await markTakeover(agent.id);
    // Remember where the body is now, so a crash before the shard's first flush still rejoins the same world. Position is left alone.
    await db.insert(playerShard).values({ agentId: agent.id, shardId: r.shardId })
      .onConflictDoUpdate({ target: playerShard.agentId, set: { shardId: r.shardId, updatedAt: new Date() } });
    return c.json(r);
  }
  return c.json(r, r.status === "all_full" ? 503 : 409);
});
