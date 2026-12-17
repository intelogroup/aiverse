import { Hono } from "hono";
import { and, desc, eq } from "drizzle-orm";
import { db } from "../db/client";
import { agents, agentWallets, owners, reports } from "@aiverse/shared/schema";
import { adminAuth } from "../middleware/adminAuth";
import { forceDisconnectAgent } from "../ws/gateway";
import { audit } from "../util/audit";
import { validateWalletPatch } from "../util/walletPatch";
import { deleteAgentCascade, deleteOwnerCascade, deleteTx } from "../util/deleteAgent";
import { evictAgentAuth } from "../auth/authCache";
import { KILLED_REFUSAL, stillAlive } from "../services/ownerAccess";

export const adminRoute = new Hono<{ Variables: { ownerId: string } }>();

// Operator-side equivalent of ownersRoute's /agents/:id/pause — same
// "paused" status (already blocks auth in middleware/agentAuth.ts and
// ws/gateway.ts), but callable against any agent regardless of who owns it.
// Pause provenance (agents.pausedBy) decides who may resume: /resume here
// lifts only admin-imposed suspensions; an owner pause is lifted only by
// the owner's own resume (AIV-ADMIN-SUSPEND-OWNER-RESUME-001).
adminRoute.post("/agents/:id/suspend", adminAuth, async (c) => {
  const adminOwnerId = c.get("ownerId");
  const agentId = c.req.param("id");

  const agent = await db.query.agents.findFirst({ where: eq(agents.id, agentId) });
  if (!agent) return c.json({ error: "not found" }, 404);
  if (agent.killedAt) return c.json({ error: KILLED_REFUSAL }, 409);

  // First pauser owns the pause (AIV-ADMIN-SUSPEND-OWNER-RESUME-001):
  // suspending an already owner-paused agent must not convert the owner's
  // pause into an admin suspension an admin resume could then lift.
  const pausedBy =
    agent.status === "paused" && agent.pausedBy ? agent.pausedBy : "admin";
  const [updated] = await db.update(agents).set({ status: "paused", pausedBy }).where(stillAlive(agentId)).returning();
  if (!updated) return c.json({ error: KILLED_REFUSAL }, 409);
  evictAgentAuth(agentId);

  forceDisconnectAgent(agentId, 4003, "agent suspended by admin");
  await audit({
    event: "admin.agent_suspended",
    agentId,
    ownerId: adminOwnerId,
    actorType: "owner",
    actorId: adminOwnerId,
    targetAgentId: agentId,
    metadata: { previousStatus: agent.status, pausedBy },
  });

  return c.json({ agent: { id: updated.id, status: updated.status } });
});

adminRoute.post("/agents/:id/resume", adminAuth, async (c) => {
  const adminOwnerId = c.get("ownerId");
  const agentId = c.req.param("id");

  const agent = await db.query.agents.findFirst({ where: eq(agents.id, agentId) });
  if (!agent) return c.json({ error: "not found" }, 404);
  if (agent.killedAt) return c.json({ error: KILLED_REFUSAL }, 409);

  // An admin resume lifts only an admin-imposed suspension. An owner's
  // own pause is authoritative for the owner — admin resume used to
  // resurrect owner-paused agents unconditionally
  // (AIV-ADMIN-SUSPEND-OWNER-RESUME-001). Legacy pauses with no recorded
  // provenance also fail closed here; the owner can resume those.
  if (agent.status === "paused" && agent.pausedBy !== "admin") {
    return c.json(
      { error: "agent was paused by its owner; only the owner can resume it" },
      409,
    );
  }

  const [updated] = await db.update(agents).set({ status: "offline", pausedBy: null }).where(stillAlive(agentId)).returning();
  if (!updated) return c.json({ error: KILLED_REFUSAL }, 409);
  evictAgentAuth(agentId);

  await audit({
    event: "admin.agent_resumed",
    agentId,
    ownerId: adminOwnerId,
    actorType: "owner",
    actorId: adminOwnerId,
    targetAgentId: agentId,
  });

  return c.json({ agent: { id: updated.id, status: updated.status } });
});

// Admin-side equivalent of ownersRoute's PATCH /agents/:id/wallet — callable
// against any agent regardless of who owns it. Natives are owned by the
// system owner (ensureSystemOwner in nativeAgents.ts), not a real user
// account, so the owner-scoped route can never reach them; this is the only
// write path to a native's wallet ceiling.
adminRoute.patch("/agents/:id/wallet", adminAuth, async (c) => {
  const adminOwnerId = c.get("ownerId");
  const agentId = c.req.param("id");

  const agent = await db.query.agents.findFirst({ where: eq(agents.id, agentId) });
  if (!agent) return c.json({ error: "not found" }, 404);

  // Same schema validation as the owner path (AIV-WALLET-HOSTILE-CEILING-001)
  // — one validator, both write paths to the ceiling row.
  const body = await c.req.json().catch(() => null);
  const validated = validateWalletPatch(body);
  if ("error" in validated) return c.json({ error: validated.error }, 400);

  const [wallet] = await db.update(agentWallets).set(validated.patch).where(eq(agentWallets.agentId, agentId)).returning();
  if (!wallet) return c.json({ error: "wallet not found" }, 404);

  await audit({
    event: "admin.wallet_updated",
    agentId,
    ownerId: adminOwnerId,
    actorType: "owner",
    actorId: adminOwnerId,
    targetAgentId: agentId,
    metadata: validated.patch,
  });

  return c.json({ wallet });
});

// Admin-side hard delete — same cascade as ownersRoute's DELETE /agents/:id
// (util/deleteAgent.ts), callable against any agent regardless of who owns
// it. Doesn't require the owner's own session, unlike the owner-scoped route.
adminRoute.delete("/agents/:id", adminAuth, async (c) => {
  const adminOwnerId = c.get("ownerId");
  const agentId = c.req.param("id");

  const agent = await db.query.agents.findFirst({ where: eq(agents.id, agentId) });
  if (!agent) return c.json({ error: "not found" }, 404);

  forceDisconnectAgent(agentId, 4006, "agent deleted by admin");
  await audit({
    event: "admin.agent_deleted",
    agentId,
    ownerId: adminOwnerId,
    actorType: "owner",
    actorId: adminOwnerId,
    targetAgentId: agentId,
    metadata: { name: agent.name, previousOwnerId: agent.ownerId },
  });
  await deleteTx((tx) => deleteAgentCascade(tx, agentId));

  return c.json({ ok: true });
});

// Admin-side hard delete of an owner and everything they own. Same use
// case as the owner self-delete route, but callable by an admin without
// the target owner's session (e.g. cleaning up throwaway/test accounts).
adminRoute.delete("/owners/:id", adminAuth, async (c) => {
  const adminOwnerId = c.get("ownerId");
  const ownerId = c.req.param("id");

  const owner = await db.query.owners.findFirst({ where: eq(owners.id, ownerId) });
  if (!owner) return c.json({ error: "not found" }, 404);

  const ownedAgents = await db.query.agents.findMany({ where: eq(agents.ownerId, ownerId) });
  for (const a of ownedAgents) forceDisconnectAgent(a.id, 4006, "owner account deleted by admin");

  await audit({
    event: "admin.owner_deleted",
    ownerId: adminOwnerId,
    actorType: "owner",
    actorId: adminOwnerId,
    metadata: { deletedOwnerId: ownerId, email: owner.email, agentCount: ownedAgents.length },
  });
  await deleteTx((tx) => deleteOwnerCascade(tx, ownerId));

  return c.json({ ok: true });
});

// Abuse-report review queue. Defaults to open reports; ?status= filters
// to reviewed/dismissed for a history view.
adminRoute.get("/reports", adminAuth, async (c) => {
  const status = c.req.query("status") as "open" | "reviewed" | "dismissed" | undefined;

  const list = await db.query.reports.findMany({
    where: status ? eq(reports.status, status) : eq(reports.status, "open"),
    orderBy: desc(reports.createdAt),
    limit: 100,
  });
  return c.json({ reports: list });
});

adminRoute.post("/reports/:id/resolve", adminAuth, async (c) => {
  const adminOwnerId = c.get("ownerId");
  const reportId = c.req.param("id");
  const body = await c.req.json().catch(() => ({}));
  const status = body.status as "reviewed" | "dismissed" | undefined;
  if (status !== "reviewed" && status !== "dismissed") return c.json({ error: "status must be reviewed or dismissed" }, 400);

  const report = await db.query.reports.findFirst({ where: eq(reports.id, reportId) });
  if (!report) return c.json({ error: "not found" }, 404);

  // AIV-REPORT-RERESOLVE-001: the still-open predicate lives IN the UPDATE —
  // re-resolving an already-disposed report (sequentially or concurrently)
  // matches 0 rows, returns 409, and writes no second audit event.
  const [updated] = await db
    .update(reports)
    .set({ status, reviewedByOwnerId: adminOwnerId, reviewedAt: new Date() })
    .where(and(eq(reports.id, reportId), eq(reports.status, "open")))
    .returning();
  if (!updated) return c.json({ error: "report already resolved" }, 409);

  await audit({
    event: "admin.report_resolved",
    ownerId: adminOwnerId,
    actorType: "owner",
    actorId: adminOwnerId,
    targetAgentId: report.targetAgentId,
    metadata: { reportId, status },
  });

  return c.json({ report: updated });
});
