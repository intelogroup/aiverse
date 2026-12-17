import { randomBytes } from "node:crypto";
import type { Redis } from "ioredis";

// Shard directory (docs/SHARD-DESIGN.md "Components" 1): which world copy a body enters. Control plane only; the shard hosts that
// heartbeat into `shard:host:*` do not exist yet, so the route is mounted behind AIVERSE_SHARDS_MODE=1 and answers all_full until then.
//
// Redis keys (all ephemeral; Postgres `player_shard` is only the "where was I last" hint):
//   shard:ids               SET of known shard ids (a host adds itself; the entry may outlive the host)
//   shard:host:{id}         JSON {wsUrl, draining}, TTL ~15 s, refreshed by the host heartbeat. Missing key = shard is dead.
//   shard:seats:{id}        ZSET agentId -> seat expiry (ms). The ONLY thing admission counts; the heartbeat count lags ~5 s.
//   shard:lease:{agentId}   shardId, TTL LEASE_TTL_S
//   shard:owner:{ownerId}   agentId, TTL LEASE_TTL_S. One active body per account: XP/credits belong to the account, so two bodies
//                           in two shards would earn twice. (Owner ruling pending; reversible by dropping the owner check in ADMIT.)
//   shard:ticket:{token}    JSON {agentId, ownerId, shardId, figure?, name?}, TTL TICKET_TTL_S, redeemed once (GETDEL).

export const HARD_CAP = 100; // returning players
export const SOFT_CAP = 80; // new players
export const LEASE_TTL_S = 45;
export const TICKET_TTL_S = 30;
export const RETRY_AFTER_MS = 5_000;

export type LiveShard = { id: string; wsUrl: string; count: number; draining: boolean };
export type Candidate = { id: string; cap: number; returning: boolean };

// Pure: the order in which to try shards. A live lease or the last shard is a "returning" candidate admitted up to the hard cap;
// everything else is fill-first (fullest open shard first, so worlds stay lively) under the soft cap.
export function candidateOrder(i: { leaseShard: string | null; lastShard: string | null; shards: LiveShard[]; forceNew: boolean }): Candidate[] {
  const byId = new Map(i.shards.map((s) => [s.id, s]));
  if (i.leaseShard && byId.has(i.leaseShard)) return [{ id: i.leaseShard, cap: HARD_CAP, returning: true }];
  const out: Candidate[] = [];
  const last = !i.forceNew && i.lastShard ? byId.get(i.lastShard) : undefined;
  if (last && !last.draining) out.push({ id: last.id, cap: HARD_CAP, returning: true });
  const open = i.shards
    .filter((s) => !s.draining && s.id !== last?.id && s.count < SOFT_CAP)
    .sort((a, b) => b.count - a.count);
  for (const s of open) out.push({ id: s.id, cap: SOFT_CAP, returning: false });
  return out;
}

// One atomic step: prune expired seats, refuse a second body for the account, refuse a body already leased elsewhere, enforce the
// cap, then seat + lease. Counting seats here (not the heartbeat) is what stops a join burst from overfilling a shard.
const ADMIT = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[4])
local owner = redis.call('GET', KEYS[3])
if owner and owner ~= ARGV[1] then return {0, 'body_active', owner} end
local lease = redis.call('GET', KEYS[2])
if lease and lease ~= ARGV[3] then return {0, 'elsewhere', lease} end
if not redis.call('ZSCORE', KEYS[1], ARGV[1]) and redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then return {0, 'full'} end
redis.call('ZADD', KEYS[1], tonumber(ARGV[4]) + tonumber(ARGV[5]) * 1000, ARGV[1])
redis.call('SET', KEYS[2], ARGV[3], 'EX', ARGV[5])
redis.call('SET', KEYS[3], ARGV[1], 'EX', ARGV[5])
return {1}
`;

export type AdmitResult =
  | { ok: true }
  | { ok: false; reason: "full" }
  | { ok: false; reason: "body_active"; activeAgentId: string }
  | { ok: false; reason: "elsewhere"; shardId: string };

/** What the gateway vouches for at join time: identity, and the figure (skin) and display name the shard must use, so the client cannot pick its own. */
export type Ticket = { agentId: string; ownerId: string; shardId: string; figure?: string; name?: string };

export type JoinResult =
  | { status: "joined"; shardId: string; wsUrl: string; ticket: string; rejoined: boolean }
  | { status: "same_full"; offerNew: true }
  | { status: "all_full"; retryAfterMs: number }
  | { status: "body_active"; activeAgentId: string };

const RELEASE = `
redis.call('ZREM', KEYS[1], ARGV[1])
if redis.call('GET', KEYS[2]) == ARGV[2] then redis.call('DEL', KEYS[2]) end
if redis.call('GET', KEYS[3]) == ARGV[1] then redis.call('DEL', KEYS[3]) end
return 1
`;

// Host heartbeat for one seated body: extends the seat and both leases in one step. False when the body no longer holds this
// shard's lease (released, expired, or moved), in which case the host should drop the player.
const REFRESH = `
if redis.call('GET', KEYS[2]) ~= ARGV[2] then return 0 end
redis.call('ZADD', KEYS[1], tonumber(ARGV[3]) + tonumber(ARGV[4]) * 1000, ARGV[1])
redis.call('EXPIRE', KEYS[2], ARGV[4])
if redis.call('GET', KEYS[3]) == ARGV[1] then redis.call('EXPIRE', KEYS[3], ARGV[4]) end
return 1
`;

// The Redis client is injected so the gateway (join) and a shard host (register / redeem / refresh) share one implementation.
export function createShardDirectory(redis: Redis) {
  async function admit(shardId: string, agentId: string, ownerId: string, cap: number): Promise<AdmitResult> {
    const r = (await redis.eval(
      ADMIT, 3, `shard:seats:${shardId}`, `shard:lease:${agentId}`, `shard:owner:${ownerId}`,
      agentId, cap, shardId, Date.now(), LEASE_TTL_S,
    )) as [number, string?, string?];
    if (r[0] === 1) return { ok: true };
    if (r[1] === "body_active") return { ok: false, reason: "body_active", activeAgentId: r[2]! };
    if (r[1] === "elsewhere") return { ok: false, reason: "elsewhere", shardId: r[2]! };
    return { ok: false, reason: "full" };
  }

  async function refreshSeat(shardId: string, agentId: string, ownerId: string): Promise<boolean> {
    const r = await redis.eval(
      REFRESH, 3, `shard:seats:${shardId}`, `shard:lease:${agentId}`, `shard:owner:${ownerId}`, agentId, shardId, Date.now(), LEASE_TTL_S,
    );
    return r === 1;
  }

  async function releaseSeat(shardId: string, agentId: string, ownerId: string): Promise<void> {
    await redis.eval(RELEASE, 3, `shard:seats:${shardId}`, `shard:lease:${agentId}`, `shard:owner:${ownerId}`, agentId, shardId);
  }

  // Live = host key present. Counts come from the seat ZSETs (authoritative), not from the host's heartbeat.
  async function listLiveShards(): Promise<LiveShard[]> {
    const ids = await redis.smembers("shard:ids");
    if (ids.length === 0) return [];
    const now = Date.now();
    const p = redis.pipeline();
    for (const id of ids) { p.get(`shard:host:${id}`); p.zcount(`shard:seats:${id}`, `(${now}`, "+inf"); }
    const res = (await p.exec()) ?? [];
    const out: LiveShard[] = [];
    ids.forEach((id, k) => {
      const raw = res[k * 2]?.[1] as string | null;
      if (!raw) return;
      try {
        const h = JSON.parse(raw) as { wsUrl?: unknown; draining?: unknown };
        if (typeof h.wsUrl === "string") out.push({ id, wsUrl: h.wsUrl, count: Number(res[k * 2 + 1]?.[1] ?? 0), draining: h.draining === true });
      } catch { /* a corrupt host record counts as a dead shard */ }
    });
    return out;
  }

  async function joinShard(i: { agentId: string; ownerId: string; lastShard: string | null; forceNew: boolean; figure?: string; name?: string }): Promise<JoinResult> {
    const shards = await listLiveShards();
    let leaseShard = await redis.get(`shard:lease:${i.agentId}`);
    if (leaseShard && !shards.some((s) => s.id === leaseShard)) {
      await releaseSeat(leaseShard, i.agentId, i.ownerId); // its shard died: free the stale lease so the body can be placed fresh
      leaseShard = null;
    }
    let queue = candidateOrder({ leaseShard, lastShard: i.lastShard, shards, forceNew: i.forceNew });
    const tried = new Set<string>();
    while (queue.length > 0) {
      const c = queue.shift()!;
      if (tried.has(c.id)) continue;
      tried.add(c.id);
      const r = await admit(c.id, i.agentId, i.ownerId, c.cap);
      if (r.ok) {
        const shard = shards.find((s) => s.id === c.id)!;
        const ticket = randomBytes(24).toString("base64url");
        await redis.set(`shard:ticket:${ticket}`, JSON.stringify({ agentId: i.agentId, ownerId: i.ownerId, shardId: c.id, ...(i.figure ? { figure: i.figure } : {}), ...(i.name ? { name: i.name } : {}) }), "EX", TICKET_TTL_S);
        return { status: "joined", shardId: c.id, wsUrl: shard.wsUrl, ticket, rejoined: c.returning };
      }
      if (r.reason === "body_active") return { status: "body_active", activeAgentId: r.activeAgentId };
      if (r.reason === "elsewhere") { // lost a race with a concurrent join of the same body: follow its lease
        if (shards.some((s) => s.id === r.shardId)) queue.unshift({ id: r.shardId, cap: HARD_CAP, returning: true });
        continue;
      }
      if (c.returning) return { status: "same_full", offerNew: true }; // J3: the player decides whether to enter a new world
    }
    return { status: "all_full", retryAfterMs: RETRY_AFTER_MS };
  }

  // Called by the shard host when a client connects. Single use.
  async function redeemTicket(ticket: string): Promise<Ticket | null> {
    const raw = await redis.getdel(`shard:ticket:${ticket}`);
    if (!raw) return null;
    try { return JSON.parse(raw) as Ticket; } catch { return null; }
  }

  return { admit, refreshSeat, releaseSeat, listLiveShards, joinShard, redeemTicket };
}

export type ShardDirectory = ReturnType<typeof createShardDirectory>;
export * from "./host";
