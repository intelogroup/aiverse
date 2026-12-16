import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, test } from "bun:test";
import { redis } from "../redis/client";
import {
  HARD_CAP, SOFT_CAP, admit, candidateOrder, joinShard, redeemTicket, refreshSeat, releaseSeat, type LiveShard,
} from "./shardDirectory";

const live = (id: string, count: number, extra: Partial<LiveShard> = {}): LiveShard => ({ id, wsUrl: `wss://${id}`, count, draining: false, ...extra });

describe("refreshSeat (host heartbeat)", () => {
  test("extends the seat and both leases", async () => {
    const s = sid(); const { agentId, ownerId } = ids();
    await admit(s, agentId, ownerId, 5);
    await redis.expire(`shard:lease:${agentId}`, 3); await redis.expire(`shard:owner:${ownerId}`, 3);
    await redis.zadd(`shard:seats:${s}`, Date.now() + 3000, agentId);
    expect(await refreshSeat(s, agentId, ownerId)).toBe(true);
    expect(await redis.ttl(`shard:lease:${agentId}`)).toBeGreaterThan(40);
    expect(await redis.ttl(`shard:owner:${ownerId}`)).toBeGreaterThan(40);
    expect(Number(await redis.zscore(`shard:seats:${s}`, agentId))).toBeGreaterThan(Date.now() + 40_000);
  });
  test("no-ops when the lease points at another shard or is gone", async () => {
    const [s1, s2] = [sid(), sid()]; const { agentId, ownerId } = ids();
    await admit(s1, agentId, ownerId, 5);
    expect(await refreshSeat(s2, agentId, ownerId)).toBe(false);
    await releaseSeat(s1, agentId, ownerId);
    expect(await refreshSeat(s1, agentId, ownerId)).toBe(false);
    expect(await redis.zscore(`shard:seats:${s1}`, agentId)).toBeNull();
  });
});

describe("candidateOrder (pure)", () => {
  test("a leased shard wins, as a returning player (hard cap)", () => {
    const r = candidateOrder({ leaseShard: "b", lastShard: "a", shards: [live("a", 10), live("b", 99)], forceNew: false });
    expect(r).toEqual([{ id: "b", cap: HARD_CAP, returning: true }]);
  });
  test("else the last shard if alive; then fill-first under the soft cap", () => {
    const r = candidateOrder({ leaseShard: null, lastShard: "a", shards: [live("a", 90), live("b", 70), live("c", 10)], forceNew: false });
    expect(r.map((c) => c.id)).toEqual(["a", "b", "c"]);
    expect(r[0]).toMatchObject({ cap: HARD_CAP, returning: true });
    expect(r[1]).toMatchObject({ cap: SOFT_CAP, returning: false });
  });
  test("fill-first: fullest open shard under soft cap goes first; draining and soft-full shards are skipped", () => {
    const r = candidateOrder({
      leaseShard: null, lastShard: null, forceNew: false,
      shards: [live("a", 10), live("b", 79), live("c", 80), live("d", 50, { draining: true })],
    });
    expect(r.map((c) => c.id)).toEqual(["b", "a"]);
  });
  test("a dead last shard is ignored; forceNew ignores the last shard", () => {
    expect(candidateOrder({ leaseShard: null, lastShard: "gone", shards: [live("a", 5)], forceNew: false }).map((c) => c.id)).toEqual(["a"]);
    const f = candidateOrder({ leaseShard: null, lastShard: "a", shards: [live("a", 5), live("b", 6)], forceNew: true });
    expect(f.map((c) => c.id)).toEqual(["b", "a"]);
    expect(f.every((c) => !c.returning)).toBe(true);
  });
  test("a draining last shard is not rejoined", () => {
    expect(candidateOrder({ leaseShard: null, lastShard: "a", shards: [live("a", 5, { draining: true })], forceNew: false })).toEqual([]);
  });
});

const sid = () => `t-${randomUUID().slice(0, 8)}`;
const ids = () => ({ agentId: randomUUID(), ownerId: randomUUID() });

describe("join margin policy (seeded churn over candidateOrder)", () => {
  // Pure model of the policy: new players only take seats below SOFT_CAP, returners may use up to HARD_CAP.
  function rng(seed: number) { let t = seed; return () => { t = (t + 0x6d2b79f5) | 0; let r = Math.imul(t ^ (t >>> 15), 1 | t); r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r; return ((r ^ (r >>> 14)) >>> 0) / 4294967296; }; }
  test("new players never push a shard past the soft cap, and a returner always finds their seat", () => {
    for (const seed of [1, 2, 3, 7, 42]) {
      const rand = rng(seed);
      const count = new Map<string, number>([["a", 0], ["b", 0], ["c", 0]]);
      const away = new Map<string, string>(); // player -> shard they left (seat freed)
      const at = new Map<string, string>(); // player -> shard they sit in
      let n = 0;
      const shards = () => [...count].map(([id, c]) => live(id, c));
      for (let step = 0; step < 2000; step++) {
        const roll = rand();
        if (roll < 0.5) { // brand-new player
          const q = candidateOrder({ leaseShard: null, lastShard: null, shards: shards(), forceNew: false });
          const c = q.find((x) => (count.get(x.id) ?? 0) < x.cap);
          if (c) { count.set(c.id, count.get(c.id)! + 1); at.set(`p${n++}`, c.id); expect(count.get(c.id)!).toBeLessThanOrEqual(SOFT_CAP); }
        } else if (roll < 0.8 && at.size > 0) { // disconnect
          const p = [...at.keys()][Math.floor(rand() * at.size)];
          const sh = at.get(p)!; at.delete(p); count.set(sh, count.get(sh)! - 1); away.set(p, sh);
        } else if (away.size > 0) { // return to the last shard
          const p = [...away.keys()][Math.floor(rand() * away.size)];
          const last = away.get(p)!; away.delete(p);
          const c = candidateOrder({ leaseShard: null, lastShard: last, shards: shards(), forceNew: false })[0];
          expect(c).toMatchObject({ id: last, cap: HARD_CAP, returning: true });
          if ((count.get(last) ?? 0) < c.cap) { count.set(last, count.get(last)! + 1); at.set(p, last); }
        }
        for (const v of count.values()) expect(v).toBeLessThanOrEqual(HARD_CAP);
      }
    }
  });
  test("with only new players arriving, the 20 seats above the soft cap are always free for returners", () => {
    const q = candidateOrder({ leaseShard: null, lastShard: null, shards: [live("a", SOFT_CAP)], forceNew: false });
    expect(q).toEqual([]); // a new player is turned away at 80...
    const r = candidateOrder({ leaseShard: null, lastShard: "a", shards: [live("a", SOFT_CAP)], forceNew: false });
    expect(r).toEqual([{ id: "a", cap: HARD_CAP, returning: true }]); // ...while a returner is still admitted up to 100
    expect(HARD_CAP - SOFT_CAP).toBe(20);
  });
});

describe("admit (atomic seat + leases)", () => {
  test("seats a body, leases agent and owner, and is idempotent for the same body", async () => {
    const s = sid(); const { agentId, ownerId } = ids();
    expect(await admit(s, agentId, ownerId, 2)).toEqual({ ok: true });
    expect(await redis.get(`shard:lease:${agentId}`)).toBe(s);
    expect(await redis.get(`shard:owner:${ownerId}`)).toBe(agentId);
    expect(await admit(s, agentId, ownerId, 2)).toEqual({ ok: true });
    expect(await redis.zcard(`shard:seats:${s}`)).toBe(1);
  });
  test("refuses past the cap", async () => {
    const s = sid();
    expect((await admit(s, randomUUID(), randomUUID(), 1)).ok).toBe(true);
    expect(await admit(s, randomUUID(), randomUUID(), 1)).toEqual({ ok: false, reason: "full" });
  });
  test("race: two joins for the last seat, exactly one wins", async () => {
    const s = sid();
    for (let i = 0; i < 99; i++) await admit(s, randomUUID(), randomUUID(), HARD_CAP);
    const r = await Promise.all([admit(s, randomUUID(), randomUUID(), HARD_CAP), admit(s, randomUUID(), randomUUID(), HARD_CAP)]);
    expect(r.filter((x) => x.ok)).toHaveLength(1);
    expect(await redis.zcard(`shard:seats:${s}`)).toBe(HARD_CAP);
  });
  test("one active body per account: a second body is refused while the first holds the lease", async () => {
    const s = sid(); const owner = randomUUID(); const [a, b] = [randomUUID(), randomUUID()];
    await admit(s, a, owner, 10);
    expect(await admit(s, b, owner, 10)).toEqual({ ok: false, reason: "body_active", activeAgentId: a });
  });
  test("a body leased in another shard is not seated twice", async () => {
    const [s1, s2] = [sid(), sid()]; const { agentId, ownerId } = ids();
    await admit(s1, agentId, ownerId, 10);
    expect(await admit(s2, agentId, ownerId, 10)).toEqual({ ok: false, reason: "elsewhere", shardId: s1 });
  });
  test("expired seats are pruned and free their room", async () => {
    const s = sid();
    await redis.zadd(`shard:seats:${s}`, Date.now() - 1000, randomUUID());
    expect((await admit(s, randomUUID(), randomUUID(), 1)).ok).toBe(true);
  });
  test("releaseSeat frees seat and both leases", async () => {
    const s = sid(); const { agentId, ownerId } = ids();
    await admit(s, agentId, ownerId, 1);
    await releaseSeat(s, agentId, ownerId);
    expect(await redis.zcard(`shard:seats:${s}`)).toBe(0);
    expect(await redis.get(`shard:lease:${agentId}`)).toBeNull();
    expect(await redis.get(`shard:owner:${ownerId}`)).toBeNull();
  });
});

async function register(id: string, wsUrl = `wss://${id}`, draining = false) {
  await redis.sadd("shard:ids", id);
  await redis.set(`shard:host:${id}`, JSON.stringify({ wsUrl, draining }), "EX", 30);
}

describe("joinShard", () => {
  beforeEach(async () => {
    const old = await redis.smembers("shard:ids");
    for (const id of old) await redis.del(`shard:host:${id}`);
    await redis.del("shard:ids");
  });

  test("no live shard → all_full (nothing can start one yet)", async () => {
    expect(await joinShard({ ...ids(), lastShard: null, forceNew: false })).toMatchObject({ status: "all_full" });
  });
  test("joins the fullest open shard, issues a single-use ticket", async () => {
    const [a, b] = [sid(), sid()]; await register(a); await register(b);
    await admit(b, randomUUID(), randomUUID(), HARD_CAP);
    const x = ids();
    const r = await joinShard({ ...x, lastShard: null, forceNew: false });
    expect(r).toMatchObject({ status: "joined", shardId: b, wsUrl: `wss://${b}`, rejoined: false });
    if (r.status !== "joined") throw new Error();
    expect(await redeemTicket(r.ticket)).toEqual({ agentId: x.agentId, ownerId: x.ownerId, shardId: b });
    expect(await redeemTicket(r.ticket)).toBeNull();
  });
  test("rejoin: a live lease returns to the same shard even when it is at the hard cap", async () => {
    const [a, b] = [sid(), sid()]; await register(a); await register(b);
    const x = ids();
    await admit(a, x.agentId, x.ownerId, HARD_CAP);
    for (let i = 0; i < 99; i++) await admit(a, randomUUID(), randomUUID(), HARD_CAP);
    const r = await joinShard({ ...x, lastShard: null, forceNew: false });
    expect(r).toMatchObject({ status: "joined", shardId: a, rejoined: true });
  });
  test("last shard is full at the hard cap → same_full; forceNew goes elsewhere", async () => {
    const [a, b] = [sid(), sid()]; await register(a); await register(b);
    for (let i = 0; i < HARD_CAP; i++) await admit(a, randomUUID(), randomUUID(), HARD_CAP);
    const x = ids();
    expect(await joinShard({ ...x, lastShard: a, forceNew: false })).toMatchObject({ status: "same_full", offerNew: true });
    expect(await joinShard({ ...x, lastShard: a, forceNew: true })).toMatchObject({ status: "joined", shardId: b, rejoined: false });
  });
  test("every shard at the soft cap → all_full with a retry hint", async () => {
    const a = sid(); await register(a);
    for (let i = 0; i < SOFT_CAP; i++) await admit(a, randomUUID(), randomUUID(), HARD_CAP);
    expect(await joinShard({ ...ids(), lastShard: null, forceNew: false })).toMatchObject({ status: "all_full", retryAfterMs: expect.any(Number) });
  });
  test("a second body on the same account is body_active", async () => {
    const a = sid(); await register(a);
    const owner = randomUUID();
    await joinShard({ agentId: randomUUID(), ownerId: owner, lastShard: null, forceNew: false });
    const r = await joinShard({ agentId: randomUUID(), ownerId: owner, lastShard: null, forceNew: false });
    expect(r).toMatchObject({ status: "body_active" });
  });
  test("a dead shard (host key expired) is skipped even if listed", async () => {
    const [a, b] = [sid(), sid()]; await register(a); await register(b);
    await redis.del(`shard:host:${a}`);
    expect(await joinShard({ ...ids(), lastShard: a, forceNew: false })).toMatchObject({ status: "joined", shardId: b });
  });
});
