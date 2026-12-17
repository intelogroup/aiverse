import type { Redis } from "ioredis";

// Shard host side of the directory contract (docs/SHARD-HOST-DESIGN.md "Registration/heartbeat"). Lives beside the directory so the
// key layout and TTLs have one owner. Redis stays the only authority: the host publishes liveness, admission counts seats.

export const HOST_TTL_S = 15;
export const HEARTBEAT_MS = 5_000;

// Two processes can briefly share one shard id (an old and a new instance overlapping on a deploy). Each process stamps its host record
// with its own instance id: start() takes the id over, a heartbeat never overwrites a record another instance owns, and stop() only
// deregisters (and drops seats) while the record is still its own.
const PUBLISH = `
local cur = redis.call("GET", KEYS[1])
if cur and ARGV[4] ~= "1" then
  local ok, rec = pcall(cjson.decode, cur)
  if ok and type(rec) == "table" and rec.instance ~= ARGV[1] then return 0 end
end
redis.call("SADD", KEYS[2], ARGV[5])
redis.call("SET", KEYS[1], ARGV[2], "EX", ARGV[3])
return 1`;
const STOP = `
local cur = redis.call("GET", KEYS[1])
if cur then
  local ok, rec = pcall(cjson.decode, cur)
  if ok and type(rec) == "table" and rec.instance ~= ARGV[1] then return 0 end
end
redis.call("SREM", KEYS[2], ARGV[2])
redis.call("DEL", KEYS[1], KEYS[3])
return 1`;

export type ShardHostOptions = { id: string; wsUrl: string; heartbeatMs?: number; ttlS?: number };

export function createShardHost(redis: Redis, opts: ShardHostOptions) {
  const { id, wsUrl } = opts;
  const heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS;
  const ttlS = opts.ttlS ?? HOST_TTL_S;
  let draining = false;
  let stopped = true;
  let timer: ReturnType<typeof setInterval> | null = null;

  const instance = crypto.randomUUID();
  // Latched once a publish finds another instance's record: this process then never writes or deletes the id again, even if the
  // newer instance's key expires during a stall (otherwise the old instance would re-register itself and wipe the new one's seats).
  let superseded = false;
  const publish = async (takeover = false) => {
    if (stopped || superseded) return;
    // SADD every beat: a pruned or lost set entry heals itself instead of orphaning a live host
    const won = await redis.eval(PUBLISH, 2, `shard:host:${id}`, "shard:ids", instance, JSON.stringify({ wsUrl, draining, instance }), ttlS, takeover ? "1" : "0", id);
    if (won === 0) superseded = true;
  };
  const beat = () => { publish().catch(() => {}); }; // a missed beat is covered by the TTL margin; the next one retries

  return {
    id,
    isDraining: () => draining,
    async start() {
      if (!stopped) return;
      stopped = false;
      await publish(true);
      timer = setInterval(beat, heartbeatMs);
    },
    // Stop admitting at once (candidateOrder skips draining shards); seated players keep playing until stop().
    async drain() {
      draining = true;
      await publish();
    },
    // Deregister and drop this shard's seats, unless a newer instance owns the id. Leases (<=45 s) expire on their own and point at a shard that is no longer listed.
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
      if (superseded) return;
      await redis.eval(STOP, 3, `shard:host:${id}`, "shard:ids", `shard:seats:${id}`, instance, id);
    },
  };
}

export type ShardHost = ReturnType<typeof createShardHost>;
