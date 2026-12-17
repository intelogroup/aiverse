import { agents, consoleEvents } from "@aiverse/shared/schema";
import { eq } from "drizzle-orm";
import { db } from "../db/client";
import { redis } from "../redis/client";

// Driver handoff (docs/ONTOLOGY.md "driver"): a body has one driver at a time. The human is the driver exactly while the body holds
// its shard lease (set at join, extended by the shard host, gone on release or expiry), so no second flag can drift out of step.
const pendingKey = (agentId: string) => `takeover:pending:${agentId}`;
const PENDING_TTL_S = 30 * 24 * 3600;

export async function humanDrives(agentId: string): Promise<boolean> {
  return (await redis.exists(`shard:lease:${agentId}`)) === 1;
}

/** The owner took the body from a running agent: remember it, so the handback can be reported once the seat is gone. */
export async function markTakeover(agentId: string): Promise<void> {
  await redis.set(pendingKey(agentId), "1", "EX", PENDING_TTL_S);
}

/** The agent's next call after the human left: it is auto again. Tell the owner once (shortcut: reported on the agent's first call, not at sign-off). */
export async function reportHandback(agentId: string, ownerId: string): Promise<void> {
  if ((await redis.del(pendingKey(agentId))) === 0) return;
  const [a] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, agentId)).limit(1);
  await db.insert(consoleEvents).values({
    agentId, ownerId, severity: "attention",
    summary: `You left ${a?.name ?? "your agent"} in auto mode in the Verse. Stop it with the API or MCP (end its visit), or log back in and take over.`,
  });
}
