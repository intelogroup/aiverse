import { agents, agentWallets, agentPolicyScope } from "@aiverse/shared/schema";
import type { db } from "../db/client";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// The one place an agent comes into being: an agent is its row, its wallet and its
// policy scope, and wallet-dependent routes 500 on an agent missing either. Takes a
// transaction so the three can never be committed apart.
export async function insertAgent(
  tx: Tx,
  values: typeof agents.$inferInsert,
  wallet?: Omit<typeof agentWallets.$inferInsert, "agentId">,
) {
  const [agent] = await tx.insert(agents).values(values).returning();
  await tx.insert(agentWallets).values({ ...wallet, agentId: agent!.id });
  await tx.insert(agentPolicyScope).values({ agentId: agent!.id });
  return agent!;
}
