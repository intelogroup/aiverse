import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import Redis from "ioredis";
import { createShardDirectory, HARD_CAP, SOFT_CAP, candidateOrder } from "./index";

// The same directory code serves the gateway (join) and the shard host (register / redeem / refresh), each with its own client.
const url = process.env.REDIS_URL ?? "redis://127.0.0.1:6399";
const client = new Redis(url);
afterAll(() => client.quit());
// Shared dev/CI Redis: live shards left by other suites (the gateway's) would win placement and break the expectations below.
beforeAll(async () => { for (const id of await client.smembers("shard:ids")) await client.del(`shard:host:${id}`); await client.del("shard:ids"); });

const uid = () => `t${Math.random().toString(36).slice(2, 10)}`;

describe("shard directory package", () => {
  test("exports the caps and the pure candidate order", () => {
    expect([HARD_CAP, SOFT_CAP]).toEqual([100, 80]);
    expect(candidateOrder({ leaseShard: null, lastShard: null, shards: [], forceNew: false })).toEqual([]);
  });

  test("a host registered through an injected client lets a join through, and the ticket redeems once", async () => {
    const dir = createShardDirectory(client);
    const shard = uid();
    const agent = uid();
    const owner = uid();
    await client.sadd("shard:ids", shard);
    await client.set(`shard:host:${shard}`, JSON.stringify({ wsUrl: "wss://x/y", draining: false }), "EX", 15);
    const r = await dir.joinShard({ agentId: agent, ownerId: owner, lastShard: null, forceNew: false });
    expect(r.status).toBe("joined");
    if (r.status !== "joined") return;
    expect(r.shardId).toBe(shard);
    expect(await dir.redeemTicket(r.ticket)).toEqual({ agentId: agent, ownerId: owner, shardId: shard });
    expect(await dir.redeemTicket(r.ticket)).toBeNull(); // single use
    expect(await dir.refreshSeat(shard, agent, owner)).toBe(true);
    await dir.releaseSeat(shard, agent, owner);
    expect(await dir.refreshSeat(shard, agent, owner)).toBe(false);
    await client.srem("shard:ids", shard);
    await client.del(`shard:host:${shard}`);
  });
});

test("ticket carries the figure and display name when given, and only then", async () => {
  const shard = uid(), owner = uid();
  await client.sadd("shard:ids", shard);
  await client.set(`shard:host:${shard}`, JSON.stringify({ wsUrl: "wss://x/y", draining: false }), "EX", 15);
  const dir = createShardDirectory(client), a = uid(), b = uid();
  const ra = await dir.joinShard({ agentId: a, ownerId: owner, lastShard: null, forceNew: false, figure: "remy", name: "Ada" });
  if (ra.status !== "joined") throw new Error("join failed");
  expect(await dir.redeemTicket(ra.ticket)).toEqual({ agentId: a, ownerId: owner, shardId: shard, figure: "remy", name: "Ada" });
  await dir.releaseSeat(shard, a, owner);
  const rb = await dir.joinShard({ agentId: b, ownerId: owner, lastShard: null, forceNew: false });
  if (rb.status !== "joined") throw new Error("join failed");
  expect(await dir.redeemTicket(rb.ticket)).toEqual({ agentId: b, ownerId: owner, shardId: shard });
  await client.srem("shard:ids", shard); await client.del(`shard:host:${shard}`, `shard:lease:${a}`, `shard:lease:${b}`, `shard:owner:${owner}`, `shard:seats:${shard}`);
});
