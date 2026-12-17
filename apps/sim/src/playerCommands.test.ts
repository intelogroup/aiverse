import { afterAll, describe, expect, test } from "bun:test";
import Redis from "ioredis";
import { createShardDirectory, createShardHost } from "@aiverse/shard-directory";
import { createPlayerSessions, type PlayerSocket, type PlayerWorld } from "./playerSessions";

const redis = new Redis(process.env.REDIS_URL ?? "redis://127.0.0.1:6399");
const dir = createShardDirectory(redis);
afterAll(() => redis.quit());
const uid = () => `p${Math.random().toString(36).slice(2, 9)}`;

function fakeSocket() {
  const sent: any[] = [];
  let closed: { code: number; reason?: string } | null = null;
  const sock: PlayerSocket = { send: (s) => void sent.push(JSON.parse(s)), close: (code, reason) => void (closed ??= { code, reason }) };
  return { sock, sent, closed: () => closed };
}
class BadAction extends Error { code = "invalid_action"; }
function fakeWorld() {
  const bodies = new Set<string>(), log: string[] = [], seen = new Map<string, unknown>(), calls: any[] = [];
  const world: PlayerWorld = {
    has: (id) => bodies.has(id),
    attach: (id, figure) => { log.push(`attach:${id}`); calls.push({ attach: figure }); bodies.add(id); },
    detach: (id) => { log.push(`detach:${id}`); bodies.delete(id); },
    act: async (id, m) => {
      if (m.action === "bad") throw new BadAction("bad action");
      const replay = seen.has(`${id}:${m.id}`);
      seen.set(`${id}:${m.id}`, m.action);
      log.push(`act:${id}:${m.id}`); calls.push({ act: m.name });
      return { replay, act: { id: m.id, state: "running" } };
    },
  };
  return { world, bodies, log, calls };
}
async function setup(opts: { graceMs?: number; actPerS?: number; now?: () => number } = {}) {
  const shardId = uid(), w = fakeWorld();
  const host = createShardHost(redis, { id: shardId, wsUrl: "wss://s/ws", heartbeatMs: 50 });
  await host.start();
  const sessions = createPlayerSessions({ dir, shardId, world: w.world, refreshMs: 30, ...opts });
  const join = async (agentId = uid(), ownerId = uid(), extra: { figure?: string; name?: string } = {}) => {
    const r = await dir.joinShard({ agentId, ownerId, lastShard: shardId, forceNew: false, ...extra });
    if (r.status !== "joined" || r.shardId !== shardId) throw new Error("join failed");
    return { agentId, ownerId, ticket: r.ticket };
  };
  const seat = async (agentId?: string, extra: { figure?: string; name?: string } = {}) => {
    const p = await join(agentId, undefined, extra), c = fakeSocket(), h = sessions.open(c.sock);
    await h.message(JSON.stringify({ type: "hello", ticket: p.ticket }));
    return { p, c, h };
  };
  const send = (h: { message: (s: string) => Promise<void> }, m: unknown) => h.message(JSON.stringify(m));
  const done = async () => { await sessions.closeAll(1012); await host.stop(); };
  return { shardId, sessions, w, seat, join, send, done };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("player commands", () => {
  test("welcome attaches the body under the ticket's agentId", async () => {
    const t = await setup();
    const { p, c } = await t.seat();
    expect(c.sent[0].type).toBe("welcome");
    expect(t.w.log).toEqual([`attach:${p.agentId}`]);
    await t.done();
  });

  test("act is passed to the world and acked; replaying the same id is acked as replay", async () => {
    const t = await setup();
    const { p, c, h } = await t.seat();
    await t.send(h, { type: "act", id: "a1", action: { type: "go_to", place: "tea" } });
    await t.send(h, { type: "act", id: "a1", action: { type: "go_to", place: "tea" } });
    expect(c.sent.slice(1)).toEqual([
      { type: "ack", id: "a1", status: "accepted", act: { id: "a1", state: "running" } },
      { type: "ack", id: "a1", status: "replay", act: { id: "a1", state: "running" } },
    ]);
    expect(t.w.log).toContain(`act:${p.agentId}:a1`);
    await t.done();
  });

  test("bad action, bad message and rate limit answer with an error frame and keep the socket open", async () => {
    let now = 0;
    const t = await setup({ actPerS: 2, now: () => now });
    const { c, h } = await t.seat();
    await t.send(h, { type: "act", id: "x", action: "bad" });
    await h.message("not json");
    await t.send(h, { type: "nope" });
    await t.send(h, { type: "act", action: {} });                       // no id
    expect(c.sent.slice(1).map((m) => m.code)).toEqual(["invalid_action", "bad_message", "bad_message", "bad_message"]);
    for (let i = 0; i < 6; i++) await t.send(h, { type: "act", id: "r" + i, action: {} });   // burst of 4, then refused
    const codes = c.sent.slice(5).map((m) => m.code ?? m.type);
    expect(codes.filter((x) => x === "rate_limited").length).toBeGreaterThan(0);
    expect(codes[0]).toBe("ack");
    expect(c.closed()).toBeNull();
    now += 1000;                                                          // bucket refills with time
    await t.send(h, { type: "act", id: "later", action: {} });
    expect(c.sent.at(-1).type).toBe("ack");
    await t.done();
  });

  test("reconnect within the grace keeps the body: no second attach, no detach", async () => {
    const t = await setup({ graceMs: 150 });
    const a = await t.seat();
    a.h.close();
    await sleep(40);
    const r = await t.join(a.p.agentId, a.p.ownerId), c2 = fakeSocket(), h2 = t.sessions.open(c2.sock);
    await h2.message(JSON.stringify({ type: "hello", ticket: r.ticket }));
    await sleep(250);                                                     // past the first grace window
    expect(t.w.log.filter((l) => l.startsWith("attach"))).toHaveLength(1);
    expect(t.w.log.filter((l) => l.startsWith("detach"))).toHaveLength(0);
    expect(c2.sent[0].type).toBe("welcome");
    await t.done();
  });

  test("no reconnect within the grace detaches the body", async () => {
    const t = await setup({ graceMs: 80 });
    const a = await t.seat();
    a.h.close();
    await sleep(200);
    expect(t.w.log).toEqual([`attach:${a.p.agentId}`, `detach:${a.p.agentId}`]);
    await t.done();
  });

  test("4410 replace keeps the body; the old socket's close does not start a detach timer", async () => {
    const t = await setup({ graceMs: 60 });
    const a = await t.seat();
    const b = await t.seat(a.p.agentId);
    expect(a.c.closed()?.code).toBe(4410);
    a.h.close();                                                          // the replaced socket finally closes
    await sleep(200);
    expect(t.w.log.filter((l) => l.startsWith("detach"))).toHaveLength(0);
    expect(t.sessions.count()).toBe(1);
    void b;
    await t.done();
  });

  test("4409 seat lost detaches immediately", async () => {
    const t = await setup({ graceMs: 5000 });
    const a = await t.seat();
    await redis.del(`shard:lease:${a.p.agentId}`);
    await redis.zrem(`shard:seats:${t.shardId}`, a.p.agentId);
    await sleep(150);
    expect(a.c.closed()?.code).toBe(4409);
    expect(t.w.log).toContain(`detach:${a.p.agentId}`);
    await t.done();
  });

  test("closeAll clears pending detach timers and does not detach", async () => {
    const t = await setup({ graceMs: 50 });
    const a = await t.seat();
    a.h.close();
    await t.sessions.closeAll(1012);
    await sleep(150);
    expect(t.w.log).toEqual([`attach:${a.p.agentId}`]);
    await t.done();
  });

  test("world_full on attach rejects the hello with an error and 1013", async () => {
    const t = await setup();
    t.w.world.attach = () => { throw Object.assign(new Error("full"), { code: "world_full" }); };
    const c = fakeSocket(), h = t.sessions.open(c.sock), p = await t.join();
    await h.message(JSON.stringify({ type: "hello", ticket: p.ticket }));
    expect(c.sent.at(-1)).toEqual({ type: "error", code: "world_full" });
    expect(c.closed()?.code).toBe(1013);
    expect(t.sessions.count()).toBe(0);
    await t.done();
  });

  test("the ticket's figure is used on attach and its name on every act; the client cannot override either", async () => {
    const t = await setup();
    const { c, h } = await t.seat(undefined, { figure: "remy", name: "Ada" });
    await t.send(h, { type: "act", id: "s1", action: { type: "go_to", place: "stall-0" }, name: "Mallory", figure: "evil" });
    expect(c.sent.at(-1).type).toBe("ack");
    expect(t.w.calls).toEqual([{ attach: "remy" }, { act: "Ada" }]);
    await t.done();
  });

  test("say is refused on the socket (it would skip the gateway's autonomy gate and send limit) and the socket stays open", async () => {
    const t = await setup();
    const { c, h } = await t.seat();
    await t.send(h, { type: "act", id: "s1", action: { type: "say", text: "hi" } });
    expect(c.sent.at(-1)).toEqual({ type: "error", code: "say_unsupported", id: "s1" });
    expect(t.w.calls.some((x: any) => "act" in x)).toBe(false);
    expect(c.closed()).toBeNull();
    await t.done();
  });
});
