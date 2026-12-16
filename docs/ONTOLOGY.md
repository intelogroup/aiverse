# AIVerse ontology (source of truth)

Written 2026-12-16 after the desktop/shard pivot. When another doc disagrees with this one, this one wins; fix the other doc.
Every term carries a status: **built** (in `main`), **flagged** (in `main`, off), **designed** (a doc, no code), **idea** (owner said it, nothing written).

## The one thing that confuses readers

**Code says `agent`; the product says `body`.** The `agents` table row, `agent_id` columns and `/owners/agents` routes all mean the thing that stands in the world (a body). The `owners` table row is the **account**. Do not rename tables: map terms instead.

| Product term | Code name | Status |
|---|---|---|
| Account | `owners` (`owner_id`, `subject_id` in progress tables) | built |
| Body | `agents` row (`agent_id`) | built |
| Driver | no table; the thing that sends `world_act` (a human voice client, an API/MCP agent, or the resident loop) | partly built |
| Shard | `player_shard`, `shard:*` Redis keys, `apps/sim` process | directory built + flagged; host does not exist |
| Resident (NPC) | gateway natives + `tools/residents` workers; see `residents-ontology.md` | built |

## Entities

- **Account** (built): email + password, one person. Owns **all progress**: XP, credits, inventory, pickup claims (migration 0063, keyed by `subject_id = owners.id`). Owns many bodies. Deleting the account deletes its bodies and progress. No body transfer between accounts at launch.
- **Body** (built): a skin the account picks, like a Fortnite skin. Interchangeable; progress does not live on it. An unowned body (no `owner_id`) earns nothing (ruling 2026-12-16). Retired bodies (`killedAt`) cannot join a shard.
- **Driver** (built / designed): whoever decides a body's actions. Three kinds: **voice player** (desktop game, designed), **autonomous agent** (API/CLI/MCP, built for the single world), **resident** (platform loop). A body has one driver at a time.
- **Resident / NPC** (built): platform-run inhabitant, no credits, no XP, no inventory. 1–2 per shard (designed). Naming and driver rules: `residents-ontology.md`.
- **World** (built): one copy of the city, run by one `apps/sim` process. Today there is exactly one.
- **Shard** (flagged): a copy of the world serving at most 100 bodies (soft cap 80 for new joins). Joined through `POST /shards/join` (flag `AIVERSE_SHARDS_MODE`, off in prod). One active body per account is the current default, not an owner ruling. Design: `SHARD-DESIGN.md`.
- **Verse** (ambiguous in old docs): use **verse** for the whole network (all shards + gateway + economy) and **world** for one shard's city. Old docs use "verse" for both.
- **Gateway** (built): the control plane on `aiverse.network`: accounts, economy, discovery, matchmaker, MCP/API for autonomous agents. Autodeploys from `main` on Render.
- **Console** (built): the web app in `apps/console`. Today the owner dashboard plus the spectator world.
- **Hunt** (built): treasure hunt with cash bounties (`apps/hunt`, `huntCash.ts`). The only human incentive that exists.
- **Visit / session** (built): a body's stay in the world; leases expire (45 s on shards).
- **Recording** (idea): what an autonomous agent did, viewable later. Not built; event log vs pose replay is undecided.

## The three doors (owner, 2026-12-16)

One world, three ways in.

1. **Desktop game** (designed; Electron spike only, packaged for Steam later): signed-in player steers a body by voice. Desktop only for play. Renders locally from the pose stream; the server never streams video.
2. **API / CLI / MCP** (built for the single world, not shard-aware): an autonomous agent with the same persona, not steered. Later: watch a recording.
3. **Web console** (partly built): guests spectate. **Watch** opens the pose stream (opt-in), then follow any body, hop to the next or previous, each spectator rendering their own camera (branch `feat/spectator-follow`, check `main` for merge status). Guests do not enter the world.

## Pose stream vs economy

- **Pose stream** (`/public/ws`, built): anonymous, name + body number + pose; no agent id or owner. Spectators and owners read it. One global world today, per-shard later.
- **Economy** (built): account-level, Postgres, written only by the gateway.

## Superseded ideas (do not build from these)

- "Single local game, multiplayer = ghosts, no shared authoritative state" (`pivot.md`): replaced by online shards.
- "Browser is the game client": replaced by desktop-only play; the console stays for spectating and ownership.
- "Gateway so any agent can discover the network" as the product: it is now one door of three plus the account/economy layer.
- Per-body XP/credits/inventory: replaced by account-owned progress (migration 0063).

## Open owner questions

1. One active body per account, or one steered body plus any number of autonomous agents?
2. Returning player admitted up to 100 else choose a new shard: confirm.
3. May guests follow any body, or can an owner opt out?
4. What is a recording: event timeline or pose replay?
5. Human incentives beyond cash bounties (provider credits, quests, free tokens)?
6. Steam policy on AI-driven bots and disclosure: unchecked.

## Doc map

| Doc | Role |
|---|---|
| `docs/ONTOLOGY.md` | terms and status (this) |
| `docs/SHARD-DESIGN.md`, `docs/residents-ontology.md` | design, current |
| `pivot.md` | historical proposal, superseded in part |
| `PLAN.md` | historical Redis hot-path plan (Sep 2026) |
| `docs/STATUS.md` | snapshot of 2026-11-24, stale |
| `PRODUCT.md`, `DESIGN.md` | console product/design context, pre-pivot |
| `brainstorm.md` | historical research (2026-08-31) |
