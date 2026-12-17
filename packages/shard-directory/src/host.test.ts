import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import Redis from "ioredis";
import { createShardDirectory } from "./index";
import { createShardHost } from "./host";

const url = process.env.REDIS_URL ?? "redis://127.0.0.1:6399";
const client = new Redis(url);
afterAll(() => client.quit());
// Shared Redis: live shards left by other suites would win placement and break the expectations below.
beforeAll(async () => { for (const id of await client.smembers("shard:ids")) await client.del(`shard:host:${id}`); await client.del("shard:ids"); });
const uid = () => `h${Math.random().toString(36).slice(2, 10)}`;

describe("shard host registration", () => {
  test("start registers: directory lists it live, not draining, with a TTL", async () => {
    const id = uid();
    const host = createShardHost(client, { id, wsUrl: "wss://s/ws", heartbeatMs: 50 });
    await host.start();
    const live = (await createShardDirectory(client).listLiveShards()).find((s) => s.id === id);
    expect(live).toMatchObject({ id, wsUrl: "wss://s/ws", draining: false, count: 0 });
    const ttl = await client.ttl(`shard:host:${id}`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(15);
    await host.stop();
  });

  test("heartbeat re-creates the host key if it expires", async () => {
    const id = uid();
    const host = createShardHost(client, { id, wsUrl: "wss://s/ws", heartbeatMs: 30 });
    await host.start();
    await client.del(`shard:host:${id}`);
    await Bun.sleep(120);
    expect(await client.exists(`shard:host:${id}`)).toBe(1);
    await host.stop();
  });

  test("a join can be seated on a started host and gets a ticket for it", async () => {
    const id = uid();
    const dir = createShardDirectory(client);
    const host = createShardHost(client, { id, wsUrl: "wss://s/ws", heartbeatMs: 50 });
    await host.start();
    // lastShard pins the candidate to this host even if other live shards exist in the shared Redis
    const r = await dir.joinShard({ agentId: uid(), ownerId: uid(), lastShard: id, forceNew: false });
    expect(r.status).toBe("joined");
    if (r.status === "joined") {
      expect(r.shardId).toBe(id);
      expect((await dir.redeemTicket(r.ticket))?.shardId).toBe(id);
    }
    await host.stop();
  });

  test("drain flips the flag at once, and the next heartbeat keeps it", async () => {
    const id = uid();
    const dir = createShardDirectory(client);
    const host = createShardHost(client, { id, wsUrl: "wss://s/ws", heartbeatMs: 30 });
    await host.start();
    await host.drain();
    await Bun.sleep(100);
    expect((await dir.listLiveShards()).find((s) => s.id === id)?.draining).toBe(true);
    const r = await dir.joinShard({ agentId: uid(), ownerId: uid(), lastShard: id, forceNew: false });
    expect(r.status === "joined" ? r.shardId : null).not.toBe(id); // draining shards take no one, even as the last shard
    await host.stop();
  });

  test("heartbeat re-adds the id to shard:ids if it was pruned", async () => {
    const id = uid();
    const host = createShardHost(client, { id, wsUrl: "wss://s/ws", heartbeatMs: 30 });
    await host.start();
    await client.srem("shard:ids", id);
    await Bun.sleep(100);
    expect(await client.sismember("shard:ids", id)).toBe(1);
    await host.stop();
  });

  test("a body seated on a stopped shard rejoins another shard at once (no lease lockout)", async () => {
    const dir = createShardDirectory(client);
    const [a, b] = [uid(), uid()];
    const [agent, owner] = [uid(), uid()];
    const hostA = createShardHost(client, { id: a, wsUrl: "wss://a/ws", heartbeatMs: 50 });
    await hostA.start();
    const first = await dir.joinShard({ agentId: agent, ownerId: owner, lastShard: a, forceNew: false });
    expect(first.status === "joined" ? first.shardId : null).toBe(a);
    await hostA.stop();
    const hostB = createShardHost(client, { id: b, wsUrl: "wss://b/ws", heartbeatMs: 50 });
    await hostB.start();
    const again = await dir.joinShard({ agentId: agent, ownerId: owner, lastShard: a, forceNew: false });
    expect(again.status === "joined" ? again.shardId : again.status).toBe(b);
    await hostB.stop();
  });

  test("stop deregisters and clears the shard's seats", async () => {
    const id = uid();
    const host = createShardHost(client, { id, wsUrl: "wss://s/ws", heartbeatMs: 50 });
    await host.start();
    await client.zadd(`shard:seats:${id}`, Date.now() + 60_000, "a1");
    await host.stop();
    expect(await client.sismember("shard:ids", id)).toBe(0);
    expect(await client.exists(`shard:host:${id}`)).toBe(0);
    expect(await client.exists(`shard:seats:${id}`)).toBe(0);
    await Bun.sleep(100); // no heartbeat may resurrect it
    expect(await client.exists(`shard:host:${id}`)).toBe(0);
  });

  test("seat refresh extends the lease and owner keys too (one active body holds past the first 45 s)", async () => {
    const id = uid();
    const dir = createShardDirectory(client);
    const host = createShardHost(client, { id, wsUrl: "wss://s/ws", heartbeatMs: 50 });
    await host.start();
    const [agentId, ownerId] = [uid(), uid()];
    const r = await dir.joinShard({ agentId, ownerId, lastShard: id, forceNew: false });
    expect(r.status).toBe("joined");
    await client.expire(`shard:lease:${agentId}`, 2);
    await client.expire(`shard:owner:${ownerId}`, 2);
    expect(await dir.refreshSeat(id, agentId, ownerId)).toBe(true);
    expect(await client.ttl(`shard:lease:${agentId}`)).toBeGreaterThan(30);
    expect(await client.ttl(`shard:owner:${ownerId}`)).toBeGreaterThan(30);
    await dir.releaseSeat(id, agentId, ownerId);
    await host.stop();
  });
  test("two instances with one id: the old one's stop() leaves the new one's registration and seats alone", async () => {
    const id = uid();
    const dir = createShardDirectory(client);
    const oldHost = createShardHost(client, { id, wsUrl: "wss://old/ws", heartbeatMs: 30 });
    await oldHost.start();
    const newHost = createShardHost(client, { id, wsUrl: "wss://new/ws", heartbeatMs: 30 });
    await newHost.start(); // takes over the id
    const r = await dir.joinShard({ agentId: uid(), ownerId: uid(), lastShard: id, forceNew: false });
    expect(r.status).toBe("joined"); // a player now seated on the new instance
    await oldHost.stop();
    const live = (await dir.listLiveShards()).find((s) => s.id === id);
    expect(live).toMatchObject({ wsUrl: "wss://new/ws", count: 1 });
    expect(await client.sismember("shard:ids", id)).toBe(1);
    await newHost.stop();
    expect(await client.exists(`shard:host:${id}`)).toBe(0);
  });

  test("two instances with one id: the old instance's heartbeat and drain do not overwrite the new one", async () => {
    const id = uid();
    const dir = createShardDirectory(client);
    const oldHost = createShardHost(client, { id, wsUrl: "wss://old/ws", heartbeatMs: 30 });
    await oldHost.start();
    const newHost = createShardHost(client, { id, wsUrl: "wss://new/ws", heartbeatMs: 30 });
    await newHost.start();
    await oldHost.drain(); // old instance drains during its shutdown
    expect((await dir.listLiveShards()).find((s) => s.id === id)).toMatchObject({ wsUrl: "wss://new/ws", draining: false }); // read before the new beat can mask a write
    await Bun.sleep(120); // several beats from both
    expect((await dir.listLiveShards()).find((s) => s.id === id)).toMatchObject({ wsUrl: "wss://new/ws", draining: false });
    await oldHost.stop();
    await newHost.stop();
  });

  test("a superseded instance never re-registers when the new instance's key expires, and its stop() keeps the seats", async () => {
    const id = uid();
    const dir = createShardDirectory(client);
    const oldHost = createShardHost(client, { id, wsUrl: "wss://old/ws", heartbeatMs: 30 });
    await oldHost.start();
    const newHost = createShardHost(client, { id, wsUrl: "wss://new/ws", heartbeatMs: 1_000_000 }); // stalled: never beats again
    await newHost.start();
    expect((await dir.joinShard({ agentId: uid(), ownerId: uid(), lastShard: id, forceNew: false })).status).toBe("joined");
    await oldHost.drain(); // the old instance learns it lost the id
    await client.del(`shard:host:${id}`); // the new instance stalls past its TTL
    await Bun.sleep(120); // several old beats
    expect(await client.exists(`shard:host:${id}`)).toBe(0);
    await oldHost.stop();
    expect(await client.zcard(`shard:seats:${id}`)).toBe(1);
    await newHost.stop();
  });
});
