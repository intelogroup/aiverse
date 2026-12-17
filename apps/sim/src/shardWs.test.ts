import { afterAll, describe, expect, test } from "bun:test";
import Redis from "ioredis";
import { createShardDirectory, createShardHost } from "@aiverse/shard-directory";
import { createPlayerSessions } from "./playerSessions";
import { SHARD_WS_PATH, shardWsHandlers, upgradeShardWs } from "./shardWs";

const redis = new Redis(process.env.REDIS_URL ?? "redis://127.0.0.1:6399");
const dir = createShardDirectory(redis);
afterAll(() => redis.quit());
const uid = () => `w${Math.random().toString(36).slice(2, 9)}`;

// Real Bun.serve + real WebSocket client: join through the directory, connect with the ticket, get welcome, drop and return.
describe("shard websocket endpoint", () => {
  test("ticket handshake over a real socket, then a returner reconnects", async () => {
    const shardId = uid();
    const host = createShardHost(redis, { id: shardId, wsUrl: "x", heartbeatMs: 50 });
    await host.start();
    const sessions = createPlayerSessions({ dir, shardId });
    const server = Bun.serve({
      port: 0,
      fetch: (req, srv) => (new URL(req.url).pathname === SHARD_WS_PATH && upgradeShardWs(req, srv)) || undefined,
      websocket: shardWsHandlers(sessions),
    });
    const connect = (ticket: string) => new Promise<{ msgs: any[]; ws: WebSocket; closed: Promise<number> }>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}${SHARD_WS_PATH}`);
      const msgs: any[] = [];
      const closed = new Promise<number>((r) => ws.addEventListener("close", (e) => r(e.code)));
      ws.addEventListener("message", (e) => msgs.push(JSON.parse(String(e.data))));
      ws.addEventListener("open", () => { ws.send(JSON.stringify({ type: "hello", ticket })); resolve({ msgs, ws, closed }); });
    });
    const agentId = uid(); const ownerId = uid();
    const j1 = await dir.joinShard({ agentId, ownerId, lastShard: shardId, forceNew: false });
    if (j1.status !== "joined") throw new Error("join");
    const a = await connect(j1.ticket);
    await Bun.sleep(100);
    expect(a.msgs).toEqual([{ type: "welcome", shardId, agentId }]);
    a.ws.close();
    await Bun.sleep(100);
    expect(sessions.count()).toBe(0);
    const j2 = await dir.joinShard({ agentId, ownerId, lastShard: shardId, forceNew: false });
    expect(j2.status === "joined" ? j2.rejoined : null).toBe(true);
    const b = await connect(j2.status === "joined" ? j2.ticket : "");
    await Bun.sleep(100);
    expect(b.msgs[0]).toMatchObject({ type: "welcome", agentId });
    const reuse = await connect(j2.status === "joined" ? j2.ticket : ""); // single-use
    expect(await reuse.closed).toBe(4401);
    await sessions.closeAll(1012);
    expect(await b.closed).toBe(1012);
    server.stop(true);
    await host.stop();
  });
});
