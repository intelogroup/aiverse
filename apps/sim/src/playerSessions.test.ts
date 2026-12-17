import { afterAll, describe, expect, test } from "bun:test";
import Redis from "ioredis";
import { createShardDirectory, createShardHost } from "@aiverse/shard-directory";
import { createPlayerSessions, type PlayerSocket } from "./playerSessions";

const url = process.env.REDIS_URL ?? "redis://127.0.0.1:6399";
const redis = new Redis(url);
const dir = createShardDirectory(redis);
afterAll(() => redis.quit());
const uid = () => `p${Math.random().toString(36).slice(2, 9)}`;

function fakeSocket() {
  const sent: any[] = [];
  let closed: { code: number; reason?: string } | null = null;
  const sock: PlayerSocket = { send: (s) => void sent.push(JSON.parse(s)), close: (code, reason) => void (closed ??= { code, reason }) };
  return { sock, sent, closed: () => closed };
}

async function setup(opts: { refreshMs?: number; helloTimeoutMs?: number } = {}) {
  const shardId = uid();
  const host = createShardHost(redis, { id: shardId, wsUrl: "wss://s/ws", heartbeatMs: 50 });
  await host.start();
  const sessions = createPlayerSessions({ dir, shardId, ...opts });
  const join = async (agentId = uid(), ownerId = uid()) => {
    const r = await dir.joinShard({ agentId, ownerId, lastShard: shardId, forceNew: false });
    if (r.status !== "joined" || r.shardId !== shardId) throw new Error(`join failed: ${JSON.stringify(r)}`);
    return { agentId, ownerId, ticket: r.ticket };
  };
  return { shardId, host, sessions, join };
}
const hello = (h: { message: (s: string) => Promise<void> }, ticket: string) => h.message(JSON.stringify({ type: "hello", ticket }));

describe("player sessions", () => {
  test("valid ticket: welcome with agent and shard, session counted", async () => {
    const t = await setup();
    const p = await t.join();
    const c = fakeSocket();
    const h = t.sessions.open(c.sock);
    await hello(h, p.ticket);
    expect(c.sent).toEqual([{ type: "welcome", shardId: t.shardId, agentId: p.agentId }]);
    expect(t.sessions.count()).toBe(1);
    await t.sessions.closeAll(1012);
    await t.host.stop();
  });

  test("ticket is single use", async () => {
    const t = await setup();
    const p = await t.join();
    const a = fakeSocket(); const b = fakeSocket();
    await hello(t.sessions.open(a.sock), p.ticket);
    await hello(t.sessions.open(b.sock), p.ticket);
    expect(b.sent).toEqual([{ type: "error", code: "bad_ticket" }]);
    expect(b.closed()?.code).toBe(4401);
    await t.sessions.closeAll(1012);
    await t.host.stop();
  });

  test("expired or unknown ticket is rejected", async () => {
    const t = await setup();
    const p = await t.join();
    await redis.del(`shard:ticket:${p.ticket}`); // what TTL expiry does
    const c = fakeSocket();
    await hello(t.sessions.open(c.sock), p.ticket);
    expect(c.closed()?.code).toBe(4401);
    const d = fakeSocket();
    await hello(t.sessions.open(d.sock), "nope");
    expect(d.closed()?.code).toBe(4401);
    await t.host.stop();
  });

  test("a ticket minted for another shard is rejected and not seated here", async () => {
    const t = await setup();
    const other = await setup();
    const p = await other.join();
    const c = fakeSocket();
    await hello(t.sessions.open(c.sock), p.ticket);
    expect(c.sent).toEqual([{ type: "error", code: "wrong_shard" }]);
    expect(c.closed()?.code).toBe(4403);
    expect(t.sessions.count()).toBe(0);
    await t.host.stop(); await other.host.stop();
  });

  test("garbage, wrong first message, or silence closes the socket", async () => {
    const t = await setup({ helloTimeoutMs: 60 });
    const a = fakeSocket();
    await t.sessions.open(a.sock).message("not json");
    expect(a.closed()?.code).toBe(4400);
    const b = fakeSocket();
    await t.sessions.open(b.sock).message(JSON.stringify({ type: "move" }));
    expect(b.closed()?.code).toBe(4400);
    const c = fakeSocket();
    t.sessions.open(c.sock);
    await Bun.sleep(120);
    expect(c.closed()?.code).toBe(4408);
    await t.host.stop();
  });

  test("seat refresh keeps the session; losing the seat drops the player", async () => {
    const t = await setup({ refreshMs: 40 });
    const p = await t.join();
    const c = fakeSocket();
    await hello(t.sessions.open(c.sock), p.ticket);
    await Bun.sleep(130);
    expect(c.closed()).toBeNull();
    await dir.releaseSeat(t.shardId, p.agentId, p.ownerId); // seat expired or evicted
    await Bun.sleep(100);
    expect(c.sent.at(-1)).toEqual({ type: "error", code: "seat_lost" });
    expect(c.closed()?.code).toBe(4409);
    expect(t.sessions.count()).toBe(0);
    await t.host.stop();
  });

  test("disconnect keeps the seat; the returner is readmitted to the same shard", async () => {
    const t = await setup({ refreshMs: 40 });
    const p = await t.join();
    const c = fakeSocket();
    const h = t.sessions.open(c.sock);
    await hello(h, p.ticket);
    h.close();
    expect(t.sessions.count()).toBe(0);
    expect(await dir.refreshSeat(t.shardId, p.agentId, p.ownerId)).toBe(true); // seat still held in the grace window
    const again = await dir.joinShard({ agentId: p.agentId, ownerId: p.ownerId, lastShard: t.shardId, forceNew: false });
    expect(again.status === "joined" ? [again.shardId, again.rejoined] : again.status).toEqual([t.shardId, true]);
    const c2 = fakeSocket();
    await hello(t.sessions.open(c2.sock), again.status === "joined" ? again.ticket : "");
    expect(c2.sent[0]).toMatchObject({ type: "welcome", agentId: p.agentId });
    await t.sessions.closeAll(1012);
    await t.host.stop();
  });

  test("a second connection for the same body replaces the first", async () => {
    const t = await setup();
    const p = await t.join();
    const a = fakeSocket();
    await hello(t.sessions.open(a.sock), p.ticket);
    const r = await dir.joinShard({ agentId: p.agentId, ownerId: p.ownerId, lastShard: t.shardId, forceNew: false });
    const b = fakeSocket();
    await hello(t.sessions.open(b.sock), r.status === "joined" ? r.ticket : "");
    expect(a.closed()?.code).toBe(4410);
    expect(t.sessions.count()).toBe(1);
    await t.sessions.closeAll(1012);
    await t.host.stop();
  });

  test("a socket that closes while its ticket is being redeemed is not seated", async () => {
    const t = await setup();
    const p = await t.join();
    const c = fakeSocket();
    const h = t.sessions.open(c.sock);
    const pending = hello(h, p.ticket);
    h.close();
    await pending;
    expect(t.sessions.count()).toBe(0);
    expect(c.sent).toEqual([]);
    await t.host.stop();
  });

  test("closeAll tells every player to rejoin", async () => {
    const t = await setup();
    const [p1, p2] = [await t.join(), await t.join()];
    const [a, b] = [fakeSocket(), fakeSocket()];
    await hello(t.sessions.open(a.sock), p1.ticket);
    await hello(t.sessions.open(b.sock), p2.ticket);
    await t.sessions.closeAll(1012, "shard_restarting");
    expect([a.closed()?.code, b.closed()?.code]).toEqual([1012, 1012]);
    expect(t.sessions.count()).toBe(0);
    await t.host.stop();
  });
});
