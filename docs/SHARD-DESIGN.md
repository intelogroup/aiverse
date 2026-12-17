# Shard design (draft, 2026-12-16)

Status: DRAFT for owner review. Built, flag off: the directory and `POST /shards/join` (see "Join API" below). Not built: the shard host, client transport, everything else. Numbers marked (m) were measured on a 4-core container, one run each; everything marked (?) is unverified.

## Decisions already made (owner)

- Online game; one region first.
- World copy = **shard**, hard cap **100 bodies** (soft cap 80 for new joins; NPCs count as bodies).
- Rejoin returns a player to the **same shard**.
- ~1,000 concurrent players max at launch, so ~13 shards (1 core each).
- 1–2 resident NPCs per shard (conversation seeds); ambient cars on.
- **Inventory, credits, XP are global**, in Postgres, owned by the gateway.
- One-of-a-kind pickups are claimed **once per shard** (`pickup_id:shardId`).

## Measured basis (m)

| Bodies | tick p99 | frame | per-client @10 Hz |
|---|---|---|---|
| 50 | 21 ms | 2.8 KB | 225 kbps |
| 100 | 50 ms (= budget) | 4.5 KB | 356 kbps |
| 150 | 193 ms | 5.9 KB | 475 kbps |

100 is the edge on this hardware, hence soft cap 80. `/frames` sends the whole world to every client (O(N²)): ~36 Mbps out per shard at 100 players.

## Components

```
client (Electron) ──WS──► shard host ──HTTP/internal──► gateway ──► Postgres
        │                    │  (N sim processes)          ▲
        └──HTTPS──► directory/matchmaker (gateway) ────────┘
```

1. **Directory / matchmaker** (in the gateway; control plane, may redeploy).
   `POST /shards/join` → returns `{shardId, wsUrl, ticket}`.
   Algorithm: (a) live lease for this player → that shard (if it has room, else its hard cap only blocks *new* players, a returning player is always admitted up to 100); (b) last shard in `player_shard` and still alive and < 100; (c) otherwise the open shard with the **most** players under the soft cap (fill-first keeps worlds lively); (d) none open → ask the shard host to start one.
2. **Shard host** (new service, **autodeploy OFF**, never on the `main`-autodeployed gateway). Runs N `apps/sim` processes, one per core. Registers `{shardId, host, count, capacity, draining}` in Redis with a TTL heartbeat (~5 s).
3. **Sim per shard**: today's `WorldService`, plus (new) client WebSocket, interest-managed frames, in-memory energy.
4. **Gateway** stays the single writer for the economy.

## Data model (new)

```sql
player_shard (
  agent_id uuid PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  shard_id text NOT NULL,
  x double precision, z double precision,   -- last known position
  updated_at timestamptz NOT NULL DEFAULT now()
);
```

- **Presence/lease is NOT in Postgres**: Redis key `shard:lease:{agentId}` = shardId, TTL 45 s, refreshed by the shard every 15 s. A body may exist in at most one shard; the directory sets the lease with `SET NX`. Crash → lease expires → player can re-join (to the same shard if alive, else assigned fresh).
- `player_shard` is written on leave and at most every 30 s (not per action) to protect the Neon quota (AGENTS rule 14).
- Pickup claims: **global** (decided: progress belongs to the account and the world is identical on every shard). Key `pickup_id` (per-account pickups: `pickup_id:ownerId`), no shard in the key; existing rows keep their keys, no migration. A one-of-a-kind pickup is therefore won once worldwide, by whichever account reaches it first on any shard.
- Dead shard (host lost, not drained): its `player_shard` rows point at a gone shard → directory reassigns on next join; position falls back to spawn if the saved position is invalid.

## Economy rules across shards

| Event | Where it lives | Notes |
|---|---|---|
| inventory transfer, sale, buy | gateway, Postgres | already revision-CAS + row locks; safe from any shard |
| bounty claim/settle | gateway | global; needs an active `agent_visit` — **open: how a visit maps to a shard (?)** |
| pickup | gateway, global key | see above |
| credits / XP | gateway ledger | idempotent PK `(agent, kind, source)`; shards must pass a stable `source` (act id) and **retry with the same id** |
| **energy** | **shard memory**, flushed every ~30 s and on leave | today it is insert+select+update per action (`agentEconomy.ts` `spendEnergyForAction`): at voice-steered action rates this is the likeliest DB bottleneck (?, rate unmeasured). Crash loses ≤30 s of energy. |
| move XP (1/act) | batch per 30 s, source `moves:{shardId}:{window}` | per-act ledger rows would be one insert per move |
| stall stock | gateway, **per shard** (decided) | `verse_stall_stock` becomes `(stall_id, shard_id, item_name)`, lazily seeded from `STALL_SEED`; price stays global; existing rows = shard `default`. Today stock is global, never restocks, and each buy locks all of a stall's rows (hot row across shards). `buyFromStall` and `world_buy` take `shardId`. Restocking is a separate gap. |
| bazaar tasks/escrow/delivery/verify | gateway, global | all single-transaction with row locks and guarded flips; delivery is a DB item move with no proximity check. No change. Uses its own `bazaar_balances` currency, separate from ledger credits (?, confirm `AIVERSE_BAZAAR_MODE` in prod). |

All shard→gateway calls carry an idempotency key and use retry-with-backoff, because the gateway redeploys on every `main` merge (rule 13).

## Transport (breaking change)

Today: gateway → sim over private HTTP with a shared bearer (`SIM_INTERNAL_SECRET`), act 2/s per agent. Unsuitable for live players. New:

- Client ↔ shard: one **WebSocket per player**, authenticated by a short-lived single-use ticket from the directory (same pattern as rule 12: fresh ticket per connect, never cached).
- Upstream: input/commands (~1–3 KB/s/player (m)). Downstream: **interest-managed frames** (only bodies within radius R plus named/party bodies) and **delta** encoding, not whole-world. Target: per-client downstream roughly constant instead of growing with N. (?) Needs a prototype; I have no measurement of the saving.
- Reconnect with backoff; the client treats a socket drop as "rejoin same shard" (lease still held for 45 s).

## Deploys and lifecycle

- Shard host deploys by **drain**: mark `draining` (no new joins) → wait for players to leave or hit a timeout → restart. Render's WebSocket connections end when an instance is replaced and the default shutdown delay is 30 s (max 300 s) per [Render docs](https://render.com/docs/websocket), so drain must happen *before* the deploy, not rely on the grace window.
- Gateway redeploys do not touch live shards; they only interrupt economy calls (retried).
- Shard count autoscaling: launch with a fixed pool (~13 sims for 1,000), directory starts/stops sims by occupancy; scale-down only an empty shard.

## Join API (built, flag off)

`POST /shards/join` (owner session; body `{agentId, forceNew?}`), mounted only when `AIVERSE_SHARDS_MODE=1`. Code: `apps/gateway/src/world/shardDirectory.ts`, `routes/shards.ts`. No shard host registers yet, so with the flag on it answers `all_full`.

| Response | HTTP | UI state |
|---|---|---|
| `joined {shardId, wsUrl, ticket, rejoined}` | 200 | J2 when `rejoined` |
| `same_full {offerNew}` (last shard at 100) | 409 | J3; client re-posts with `forceNew:true` |
| `all_full {retryAfterMs}` | 503 | J4 (retry only; no queue yet) |
| `body_active {activeAgentId}` | 409 | B3 |

J1 (finding) and J5 (timeout) are client-side. Admission is one Redis Lua script over a per-shard seat ZSET (not the heartbeat count), so two joins for the last seat cannot both win. Host contract: `shard:ids` SET + `shard:host:{id}` JSON `{wsUrl, draining}` with TTL; the host redeems a ticket with `redeemTicket` (GETDEL, 30 s, single use; returns `{agentId, ownerId, shardId}`), calls `refreshSeat(shardId, agentId, ownerId)` for every seated body well inside 45 s (extends `shard:seats:{id}`, `shard:lease:{agentId}` and `shard:owner:{ownerId}` together; false = drop the player), and `releaseSeat` on leave.

Defaults chosen without an owner ruling (reversible): **one active body per account** (an owner lease in the same script; otherwise two bodies in two shards earn the account XP/credits twice); Q3 = a returning player is admitted up to 100, new players up to 80, and a full last shard returns `same_full` rather than auto-moving.

## Social seeding

Experiment `experiments/social-life-sharding/ANALYSIS.md`: a shard without a social "first-talker" produced almost no speech. Each shard spawns 1–2 resident NPCs (count against the cap) that initiate conversation and give new arrivals something to hear. NPC brain runs per shard but on the **gateway's native-agent leader**, which today ticks 8 natives once (rule 14 singleton) — **open: whether natives can be bound to a shard**.

## What would break (checklist)

1. `/frames` full-world broadcast → must become interest-managed before launch (else ~36 Mbps/shard).
2. Gateway→sim HTTP model → replaced by client WS; `agent_visits` / action caps assume the HTTP act path (?).
3. Bazaar pickup lookups (`bazaar.ts` claim gate ~l.210 and `ensureHouseBuyOrders` ~l.845) read `verse_pickup_claims` by plain `pickup_id`/`claimKey(agentId, pickup)`; with shard keys the gate rejects real holders and house orders never see claims. Both need `shardId`. `ensureStalls` also does 8 inserts per list/buy call: check how often observe calls it.
3b. Pickup key change → migrate existing `verse_pickup_claims`; hunt/treasure docs assume global uniqueness (`TREASURE-HUNT-PLAN.md`, not re-read).
4. Energy move to memory → `world_observe` `self` block and the exhaustion gate read DB energy today; they must read the shard's value.
5. Neon quota: measure DB writes per player-hour under bot load **before** launch.
6. Autodeploy: shard host service must have autodeploy off; every `main` merge needs `[skip render]`.
7. Rule 14 singleton leader: natives/GC/outcome ledger remain one-process; shards must not double-run them.

## Open questions (owner)

1. ~~Stall stock and bazaar~~ **Closed:** stall stock per shard, bazaar global with shard-aware pickup keys.
2. NPC brains: run centrally on the gateway leader, or inside each shard host?
3. Same-shard rejoin when that shard is full (100): built as admit up to 100, else `same_full` and the player chooses a new shard. Confirm.
4. Friends/party: can players ask to join the same shard? (Not designed; changes matchmaking.)

## Next steps (measure before building)

1. Measure DB writes per player-hour with bots against the existing gateway.
2. Prototype interest-managed delta frames; re-measure at 100 on production-sized hardware.
3. ~~Read `agentStalls.ts` and `bazaar.ts`~~ done; read `mcpAgent.ts` (`world_buy`, observe) for call frequency.
4. Price shard hosting (Render plan CPU limits unchecked (?)).
