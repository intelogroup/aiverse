import { describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { agents, agentWallets, agentPolicyScope } from "@aiverse/shared/schema";
import { db } from "../db/client";
import { insertAgent } from "./insertAgent";

const values = () => {
  const id = crypto.randomUUID();
  return { name: `insert-${id.slice(0, 8)}`, agentCard: { capabilities: [], description: "t" }, apiKeyHash: id };
};

describe("insertAgent", () => {
  it("creates the agent with a wallet and a policy scope", async () => {
    const agent = await db.transaction((tx) => insertAgent(tx, values(), { autonomyMode: "autonomous" }));
    const wallet = await db.query.agentWallets.findFirst({ where: eq(agentWallets.agentId, agent.id) });
    expect(wallet?.autonomyMode).toBe("autonomous");
    expect(await db.query.agentPolicyScope.findFirst({ where: eq(agentPolicyScope.agentId, agent.id) })).toBeDefined();
  });

  it("leaves no agent row when the wallet insert fails", async () => {
    const v = values();
    await expect(db.transaction((tx) => insertAgent(tx, v, { dailyTokenBudget: 1e30 }))).rejects.toThrow();
    expect(await db.query.agents.findFirst({ where: eq(agents.name, v.name) })).toBeUndefined();
  });
});
