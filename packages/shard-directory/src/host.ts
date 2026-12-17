import type { Redis } from "ioredis";

// Shard host side of the directory contract (docs/SHARD-HOST-DESIGN.md "Registration/heartbeat"). Lives beside the directory so the
// key layout and TTLs have one owner. Redis stays the only authority: the host publishes liveness, admission counts seats.

export const HOST_TTL_S = 15;
export const HEARTBEAT_MS = 5_000;

export type ShardHostOptions = { id: string; wsUrl: string; heartbeatMs?: number; ttlS?: number };

export function createShardHost(redis: Redis, opts: ShardHostOptions) {
  const { id, wsUrl } = opts;
  const heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS;
  const ttlS = opts.ttlS ?? HOST_TTL_S;
  let draining = false;
  let stopped = true;
  let timer: ReturnType<typeof setInterval> | null = null;

  const publish = async () => {
    if (stopped) return;
    // SADD every beat: a pruned or lost set entry heals itself instead of orphaning a live host
    await redis.multi().sadd("shard:ids", id).set(`shard:host:${id}`, JSON.stringify({ wsUrl, draining }), "EX", ttlS).exec();
  };
  const beat = () => { publish().catch(() => {}); }; // a missed beat is covered by the TTL margin; the next one retries

  return {
    id,
    isDraining: () => draining,
    async start() {
      if (!stopped) return;
      stopped = false;
      await publish();
      timer = setInterval(beat, heartbeatMs);
    },
    // Stop admitting at once (candidateOrder skips draining shards); seated players keep playing until stop().
    async drain() {
      draining = true;
      await publish();
    },
    // Deregister and drop this shard's seats. Leases (<=45 s) expire on their own and point at a shard that is no longer listed.
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
      await redis.multi().srem("shard:ids", id).del(`shard:host:${id}`).del(`shard:seats:${id}`).exec();
    },
  };
}

export type ShardHost = ReturnType<typeof createShardHost>;
