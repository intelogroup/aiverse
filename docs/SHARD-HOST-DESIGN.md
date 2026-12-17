# Shard host design (draft, 2026-12-17)

Status: DRAFT for owner review. Builds on `SHARD-DESIGN.md` (policy, join API, data model). Nothing here is built. Facts about current code come from a read-only code survey; line numbers were not re-verified.

## Problem

`POST /shards/join` (flag `AIVERSE_SHARDS_MODE`, off) admits players against Redis keys, but **nothing writes `shard:ids` / `shard:host:{id}`**, so every join answers `all_full`. A shard host is the missing process: it owns one copy of the world, registers itself, redeems tickets, and streams the world to its players.

## Decision: separate service, reusing the sim

A shard host = the existing `apps/sim` process (in-memory `WorldService`, 50 ms tick, no DB/Redis) plus a new front. Not inside the gateway: the tick is a hot loop (one 4-core run: 100 bodies p99 50 ms, 150 bodies 193 ms), and a gateway stall would stall login and the API.

Why this is cheap: `world-sim` already has no Postgres or Redis dependency. Reuse `WorldService`, `AmbientWorld`, `streamProtocol`, the tick loop and the sim's security pieces (constant-time bearer check, body cap, token buckets).

## New pieces

1. **Registration/heartbeat.** On boot add own id to `shard:ids`; every ~5 s `SET shard:host:{id} {wsUrl, draining} EX 15`. On SIGTERM set `draining` and stop admitting; release seats on exit.
2. **Player WebSocket.** Public endpoint. First message carries the ticket; host does `redeemTicket` (GETDEL, single use) and **must check `ticket.shardId === own id`** (the directory does not). Then attach the body.
3. **Seat refresh.** Per body, `refreshSeat` every ~15 s; on `false` drop the player. Disconnect keeps the seat for the 45 s grace so a returner is readmitted to the same shard.
4. **Input protocol.** Client to host commands (intents from voice steering, not poses), about 1–3 KB/s per player. Rate-limited per body. Server stays authoritative (matches "first body to physically reach wins").
5. **Interest-managed broadcast.** Today `/frames` is whole-world, so downstream is O(N²) (about 36 Mbps per 100-body shard). Per-client interest set (radius R plus followed bodies) is required before 100/shard is real. `FrameDiffer` stays as the delta layer.
6. **Economy bridge.** XP, credits, inventory, stalls live in the gateway/Postgres. The host calls the gateway over an internal authenticated API with idempotency keys. Host never writes Postgres.
7. **Shared directory package.** Move `shardDirectory.ts` Lua scripts and helpers to a shared package so gateway and host use identical key logic.

## Gaps the earlier design did not name

- **Agent HTTP routing.** `simClient.ts` points at one `SIM_URL`. API/CLI/MCP agents need `/world/*` calls routed to the shard holding their lease (`shard:lease:{agentId}`). Without it, autonomous agents and desktop players land in different worlds.
- **Public ingress.** `aiverse-sim` is a private service (no public URL). Shards need a public WS endpoint (web service, or a proxy with sticky routing).
- **Provisioning.** Render gives static services; I found no mechanism here for spawning shards on demand. Launch ceiling is about 1,000 concurrent, so about 12 fixed shard services (80 soft cap) with room for returners is plausible. Dynamic scale-out is **unresolved**.
- **Ticket is opaque, not signed.** Fine while Redis is the only authority; the host must treat Redis as the source of truth and never trust client-supplied ids.
- **Restart drops all bodies** (sim state is memory-only). Deploys evict players; weekly releases need the drain path (`draining` flag plus message to clients) to be real, not just a flag.

## What would break

- Merging `shardDirectory` into a shared package touches gateway imports and its 23 tests.
- Whole-world `/frames` consumers (console spectators, `useWorldStream`) assume one world; spectators will need a shard pick (per-shard roster is an open item).
- MCP agent calls are not shard-aware (see routing above).
- Economy idempotency keys are new surface on gateway routes that currently trust their caller as the sim.
- Cost: N always-on services even at near-zero players.

## Build order (each step test-first, flag off)

1. Shared directory package; no behavior change.
2. Host skeleton: register/heartbeat/drain, no players. Test: `listLiveShards` sees it, join returns `joined` with a ticket.
3. Ticket redemption + seat refresh/release over WS with a fake client. Test: shard mismatch, reuse, expiry, returner readmitted.
4. Body attach/tick via the existing sim; command protocol with a scripted client.
5. Interest-managed frames; measure p99 and bandwidth at 100 and 150 bodies against the earlier baseline.
6. Economy bridge + agent HTTP routing.
7. Staging with 2 shards; only then turn the flag on.

## Open questions for the owner

1. Fixed shard count at launch (about 12) acceptable, or is on-demand spawning a launch requirement?
2. One Render web service per shard, or a different host for the shard fleet (the world hot loop may be cheaper on bare VMs/containers than Render)? I have not compared costs and do not know the Render per-instance limits for WebSocket connections.
3. Should autonomous (API/CLI/MCP) agents occupy seats like desktop players, or live in a separate resident shard class?
4. Is dropping all players on a weekly deploy acceptable if clients auto-rejoin within the 45 s grace?

## Known risks before staging (step 7)

- **FIXED (instance-owned host record): two processes with one `SHARD_ID`** (an old and a new instance overlapping during a deploy) share `shard:host:{id}` and `shard:seats:{id}`. The old instance's drain flag can be flipped back by the new one's heartbeat, and its `stop()` deletes seats that belong to players already on the new instance. Fix before staging: a per-process instance id in the host key value, and a compare-and-delete `stop()` in Lua. Whether Render overlaps instances on deploy is unverified.
  Fix: each process stamps the host record with its own instance id. `start()` takes the id over; heartbeats never overwrite another instance's record and latch off once they see one; `stop()` is a Lua compare-and-delete. Old-code hosts still stop unconditionally, so the first deploy of this change is unprotected. Whether Render overlaps `aiverse-sim` instances on deploy is still unverified.
- **`/shard/ws` shares a listener with the internal sim API** (bearer secret only). If the sim ever gets a public URL, the internal API becomes internet-reachable. Player sockets need their own port or service.

## Step 4: inbound commands (implemented, flag off)

After `welcome` the host attaches the body (`WorldService.attach(agentId)`, default figure) unless it is already there. Messages:

- client → host: `{type:"act", id, action}` (same `action` union and ids as `POST /bodies/:id/act`; `id` ≤ 64 chars).
- host → client: `{type:"ack", id, status:"accepted"|"replay", act}` (mirrors HTTP 202/200), or `{type:"error", code, id?}` with `bad_message`, `rate_limited`, or a `WorldError` code (`invalid_action`, `no_body`). An error never closes the socket.
- Same act path as HTTP: `runAct` in `apps/sim/src/commands.ts`; same token bucket (`bucket.ts`, 2/s, burst 4) per body.
- Attach failure (`world_full`) closes with 1013 after an error frame.

Body lifetime: disconnect starts a 45 s timer (`graceMs`); a new hello for the same agent cancels it, otherwise the body is detached. 4410 (replaced) keeps the body; 4409 (seat lost) detaches at once; `closeAll` clears the timers and does not detach. Sockets never write into the HTTP expiry map (that sweeper only detaches bodies that have an entry), so the grace timer is the only expiry for socket bodies.

Figure and name: `POST /shards/join` puts the owner-verified display name and the agent's saved figure (only if still pickable, else the default) in the ticket (`{agentId, ownerId, shardId, figure?, name?}`). The host attaches with that figure and passes the name on every act (only `say` uses it). Anything a client sends for either is ignored.

`say` is refused on the socket (`say_unsupported`, socket stays open): the autonomy gate and send-rate limit run in the gateway's `POST /act`, which the shard host cannot reach. Step 6 (economy bridge) routes `say` through that gate and lifts the refusal.

## Step 6a: gateway routes per-body calls to the lease's shard

`apps/gateway/src/world/simRouter.ts` wraps the gateway's `SimClient` when `AIVERSE_SHARDS_MODE=1`. A call to `/bodies/{agentId}/…` reads `shard:lease:{agentId}`, then `shard:host:{shardId}`, and goes to that host's HTTP origin (derived from its `wsUrl`; the internal API shares the player-socket listener, see open risk b) with the shared internal secret. Attach (`POST /bodies`), world-wide reads (`/frames`, `/roster`, `/places`) and any body without a live lease stay on the default sim, as does any call whose Redis lookup fails. Callers are unchanged. Cost: two Redis GETs per per-body call (no cache yet). Not done: `/frames` fan-in across shards (spectators still see only the default sim), idempotency key on stall buys (6b), economy decisions for pickup claims across shards.
