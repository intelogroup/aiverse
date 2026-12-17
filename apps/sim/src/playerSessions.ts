import type { ShardDirectory } from "@aiverse/shard-directory";
import { ACT_PER_S, Bucket } from "./bucket";

// Player connections on a shard host (docs/SHARD-HOST-DESIGN.md "Player WebSocket", "Seat refresh"). Transport-agnostic: the
// Bun WebSocket adapter lives in index.ts, tests drive it with fake sockets. Redis (the directory) stays the authority:
// the ticket is redeemed once, its shardId must be ours, and the seat is re-checked on a timer.
//
// Close codes: 4400 bad first message, 4401 bad/expired/used ticket, 4403 ticket for another shard, 4408 no hello in time,
// 4409 seat lost, 4410 replaced by a newer connection of the same body, 1012 shard restarting (rejoin).

export type PlayerSocket = { send(data: string): void; close(code: number, reason?: string): void };
export type PlayerHandle = { message(raw: string): Promise<void>; close(): void };

type Dir = Pick<ShardDirectory, "redeemTicket" | "refreshSeat">;
/** What a seated player may do to the world: attach its body, act, detach. The real WorldService is wired in shardHost.ts. */
export type PlayerWorld = {
  has(agentId: string): boolean;
  attach(agentId: string, figure?: string): unknown;
  detach(agentId: string): unknown;
  act(agentId: string, msg: { id: string; action: unknown; name?: string }): Promise<{ act: unknown; replay: boolean }>;
};
type Opts = { dir: Dir; shardId: string; world?: PlayerWorld; refreshMs?: number; helloTimeoutMs?: number; graceMs?: number; actPerS?: number; now?: () => number };
type Seated = { sock: PlayerSocket; agentId: string; ownerId: string; name?: string; timer: ReturnType<typeof setInterval>; acts: Bucket };

// A disconnected player keeps the seat for 45 s (directory grace). The body lives as long as the seat can: if nobody rejoins in
// graceMs the body is detached, because Redis seat expiry never reaches the sim. A new hello cancels the timer.
export function createPlayerSessions({ dir, shardId, world, refreshMs = 15_000, helloTimeoutMs = 5_000, graceMs = 45_000, actPerS = ACT_PER_S, now = Date.now }: Opts) {
  const byAgent = new Map<string, Seated>();
  const grace = new Map<string, ReturnType<typeof setTimeout>>();
  const cancelGrace = (agentId: string) => { const t = grace.get(agentId); if (t) { clearTimeout(t); grace.delete(agentId); } };
  const errCode = (e: unknown) => (e && typeof (e as { code?: unknown }).code === "string" ? (e as { code: string }).code : "internal");

  const drop = (s: Seated, code: number, reason: string, error?: string) => {
    clearInterval(s.timer);
    if (byAgent.get(s.agentId) === s) byAgent.delete(s.agentId);
    if (error === "seat_lost") world?.detach(s.agentId);
    try { if (error) s.sock.send(JSON.stringify({ type: "error", code: error })); s.sock.close(code, reason); } catch { /* socket already gone */ }
  };

  // Inbound commands are intents (docs/SHARD-HOST-DESIGN.md "Input protocol"). A bad one gets an error frame, never a close:
  // closing on a voice typo would be hostile. Only `act` exists so far.
  async function command(s: Seated, raw: string) {
    const err = (c: string, id?: string) => { try { s.sock.send(JSON.stringify(id === undefined ? { type: "error", code: c } : { type: "error", code: c, id })); } catch { /* gone */ } };
    let m: { type?: unknown; id?: unknown; action?: unknown };
    try { m = JSON.parse(raw); } catch { return err("bad_message"); }
    if (!world || m?.type !== "act" || typeof m.id !== "string" || !m.id || m.id.length > 64 || m.action === undefined) return err("bad_message");
    // `say` must pass the gateway's autonomy gate and send-rate limit; the shard host has neither, so refuse it until the economy bridge (design step 6).
    if ((m.action as { type?: unknown } | null)?.type === "say") return err("say_unsupported", m.id);
    if (!s.acts.take(now())) return err("rate_limited", m.id);
    try {
      const r = await world.act(s.agentId, { id: m.id, action: m.action, name: s.name });
      s.sock.send(JSON.stringify({ type: "ack", id: m.id, status: r.replay ? "replay" : "accepted", act: r.act }));
    } catch (e) { err(errCode(e), m.id); }
  }

  return {
    count: () => byAgent.size,

    open(sock: PlayerSocket): PlayerHandle {
      let state: "hello" | "seated" | "closed" = "hello";
      let seated: Seated | null = null;
      let gone = false; // the socket closed while the ticket was being redeemed: do not seat a ghost
      const reject = (code: number, error: string) => {
        state = "closed";
        clearTimeout(helloTimer);
        try { sock.send(JSON.stringify({ type: "error", code: error })); sock.close(code, error); } catch { /* gone */ }
      };
      const helloTimer = setTimeout(() => {
        if (state !== "hello") return;
        state = "closed";
        try { sock.close(4408, "hello_timeout"); } catch { /* gone */ }
      }, helloTimeoutMs);

      return {
        async message(raw) {
          if (state === "seated" && seated) return command(seated, raw);
          if (state !== "hello") return;
          state = "closed"; // no second hello while the ticket is being redeemed
          clearTimeout(helloTimer);
          let ticket: unknown;
          try { const m = JSON.parse(raw); ticket = m?.type === "hello" ? m.ticket : undefined; } catch { /* not json */ }
          if (typeof ticket !== "string" || !ticket || ticket.length > 200) return reject(4400, "bad_hello");
          const t = await dir.redeemTicket(ticket);
          if (!t) return reject(4401, "bad_ticket");
          if (gone) return;
          if (t.shardId !== shardId) return reject(4403, "wrong_shard"); // ticket is already consumed; the client rejoins through /shards/join
          const prev = byAgent.get(t.agentId);
          if (prev) drop(prev, 4410, "replaced");
          cancelGrace(t.agentId);
          if (world && !world.has(t.agentId)) {
            try { world.attach(t.agentId, t.figure); } catch (e) { return reject(1013, errCode(e)); } // world_full and friends: the client may retry
          }
          const s: Seated = {
            sock, agentId: t.agentId, ownerId: t.ownerId, name: t.name, acts: new Bucket(actPerS, Math.max(2, actPerS * 2), now()),
            timer: setInterval(() => {
              dir.refreshSeat(shardId, s.agentId, s.ownerId).then(
                (ok) => { if (!ok && byAgent.get(s.agentId) === s) drop(s, 4409, "seat_lost", "seat_lost"); },
                () => { /* Redis blip: the 45 s seat TTL covers a missed refresh; retry next tick */ },
              );
            }, refreshMs),
          };
          byAgent.set(t.agentId, s);
          seated = s;
          state = "seated";
          sock.send(JSON.stringify({ type: "welcome", shardId, agentId: t.agentId }));
        },
        // Disconnect keeps the seat: the 45 s grace lets the same body rejoin this shard (directory ADMIT treats it as returning).
        close() {
          gone = true;
          clearTimeout(helloTimer);
          state = "closed";
          if (seated && byAgent.get(seated.agentId) === seated) {
            clearInterval(seated.timer); byAgent.delete(seated.agentId);
            const id = seated.agentId;
            if (world) grace.set(id, setTimeout(() => { grace.delete(id); world.detach(id); }, graceMs));
          }
        },
      };
    },

    async closeAll(code: number, reason = "shard_closing") {
      for (const t of grace.values()) clearTimeout(t);   // the process is going down; do not race it with detaches
      grace.clear();
      for (const s of [...byAgent.values()]) drop(s, code, reason);
    },
  };
}
