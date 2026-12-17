import type { ShardDirectory } from "@aiverse/shard-directory";

// Player connections on a shard host (docs/SHARD-HOST-DESIGN.md "Player WebSocket", "Seat refresh"). Transport-agnostic: the
// Bun WebSocket adapter lives in index.ts, tests drive it with fake sockets. Redis (the directory) stays the authority:
// the ticket is redeemed once, its shardId must be ours, and the seat is re-checked on a timer.
//
// Close codes: 4400 bad first message, 4401 bad/expired/used ticket, 4403 ticket for another shard, 4408 no hello in time,
// 4409 seat lost, 4410 replaced by a newer connection of the same body, 1012 shard restarting (rejoin).

export type PlayerSocket = { send(data: string): void; close(code: number, reason?: string): void };
export type PlayerHandle = { message(raw: string): Promise<void>; close(): void };

type Dir = Pick<ShardDirectory, "redeemTicket" | "refreshSeat">;
type Opts = { dir: Dir; shardId: string; refreshMs?: number; helloTimeoutMs?: number };
type Seated = { sock: PlayerSocket; agentId: string; ownerId: string; timer: ReturnType<typeof setInterval> };

export function createPlayerSessions({ dir, shardId, refreshMs = 15_000, helloTimeoutMs = 5_000 }: Opts) {
  const byAgent = new Map<string, Seated>();

  const drop = (s: Seated, code: number, reason: string, error?: string) => {
    clearInterval(s.timer);
    if (byAgent.get(s.agentId) === s) byAgent.delete(s.agentId);
    try { if (error) s.sock.send(JSON.stringify({ type: "error", code: error })); s.sock.close(code, reason); } catch { /* socket already gone */ }
  };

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
          if (state !== "hello") return; // input protocol is step 4; the first message only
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
          const s: Seated = {
            sock, agentId: t.agentId, ownerId: t.ownerId,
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
          if (seated && byAgent.get(seated.agentId) === seated) { clearInterval(seated.timer); byAgent.delete(seated.agentId); }
        },
      };
    },

    async closeAll(code: number, reason = "shard_closing") {
      for (const s of [...byAgent.values()]) drop(s, code, reason);
    },
  };
}
