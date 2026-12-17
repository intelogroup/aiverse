import { Hono } from "hono";
import { HARD_CAP, SOFT_CAP } from "@aiverse/shard-directory";
import { ownerAuth } from "../middleware/ownerAuth";
import { ownerProgress } from "../world/verseProgress";
import { levelInfo } from "../world/agentEconomy";
import { listLiveShards } from "../world/shardDirectory";

// Read-only endpoints for the desktop lobby (docs/LOBBY-SPEC.md). Always mounted: with no shard hosts the list is empty.
export const lobbyRoute = new Hono<{ Variables: { ownerId: string } }>();

// The account's credits, XP and level, for the lobby chip. Owner-authenticated twin of the agent-side progress block.
lobbyRoute.get("/owners/progress", ownerAuth, async (c) => {
  const totals = await ownerProgress(c.get("ownerId"));
  return c.json({ credits: totals.credits, xp: totals.xp, ...levelInfo(totals.xp) });
});

// Live shards for the lobby cards. `open` = a new player would be admitted (not draining, under the soft cap).
lobbyRoute.get("/shards", ownerAuth, async (c) => {
  const live = await listLiveShards();
  const shards = live.map((s) => ({ id: s.id, population: s.count, softCap: SOFT_CAP, hardCap: HARD_CAP, open: !s.draining && s.count < SOFT_CAP }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return c.json({ shards });
});
