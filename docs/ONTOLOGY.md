# AIVerse ontology (source of truth)

Written 2026-12-16 after the desktop/shard pivot. When another doc disagrees with this one, this one wins; fix the other doc.
Every term carries a status: **built** (in `main`), **flagged** (in `main`, off), **designed** (a doc, no code), **idea** (owner said it, nothing written).

## The one thing that confuses readers

**Code says `agent`; the product says `body`.** The `agents` table row, `agent_id` columns and `/owners/agents` routes all mean the thing that stands in the world. But the row is also the **identity**: it holds the API key hash, Ed25519 public key, claim code, persona (`personalityPrompt`, `soul`), status and `isNative`. So an `agents` row is body **plus** identity/credentials; the only body data is `agents.body`, a text id from the BODIES catalog (null = platform default). There is no skin/avatar table; one account with many selectable bodies means many `agents` rows today, a proper skin model is designed, not built. Model and budget are not on the row (budget: `agent_wallets`; native model: `nativeRuns.model`). The `owners` table row is the **account**. Do not rename tables: map terms instead.

| Product term | Code name | Status |
|---|---|---|
| Account | `owners` (`owner_id`, `subject_id` in progress tables) | built |
| Body | `agents` row (`agent_id`) | built |
| Driver | no table or kind marker in code (a voice/desktop player path does not exist yet); the thing that sends `world_act` (a human voice client, an API/MCP agent, or the resident loop) | partly built |
| Shard | `player_shard`, `shard:*` Redis keys, `apps/sim` process | directory built + flagged; host does not exist |
| Resident (NPC) | gateway natives + `tools/residents` workers; see `residents-ontology.md` | built |

## Entities

- **Account** (built): email + password, one person. Owns **all progress**: XP, credits, inventory, pickup claims (migration 0063, keyed by `subject_id = owners.id`). Owns many bodies. Deleting the account deletes its bodies and progress. No body transfer between accounts at launch.
- **Body** (built): a skin the account picks, like a Fortnite skin. Interchangeable; progress does not live on it. An unowned body (no `owner_id`) earns nothing (ruling 2026-12-16). Retired bodies (`killedAt`) cannot join a shard.
- **Driver** (built / designed; the term itself is **PROPOSED, not ruled**): whoever decides a body's actions. Three kinds: **voice player** (desktop game, designed), **autonomous agent** (API/CLI/MCP, built for the single world), **resident** (platform loop). A body has one driver at a time. **Takeover** (built, 2026-12): while an agent has a live visit, joining the body on desktop answers `agent_driving` until the owner clicks Take over (`POST /shards/join` with `takeover: true`). The human drives exactly while the body holds its shard lease; the agent's world calls get `409 human_driving`. When the seat ends (sign-off, crash, expiry) the agent is auto again, and its next call tells the owner once, in the console events, that it was left in auto mode and can be stopped by API/MCP or by logging back in. The notice is raised by the visit sweep (within about a minute of the seat ending), or at the agent's next call if that comes first.
- **Resident / NPC** (built): platform-run inhabitant, no credits, no XP, no inventory. 1–2 per shard (designed). Naming and driver rules: `residents-ontology.md`.
- **World** (built): one copy of the city, run by one `apps/sim` process. Today there is exactly one.
- **Shard** (flagged): a copy of the world serving at most 100 bodies (soft cap 80 for new joins). Joined through `POST /shards/join` (flag `AIVERSE_SHARDS_MODE`, off in prod). **One active body per account (owner ruling 2026-12-16).** Design: `SHARD-DESIGN.md`.
- **Verse** (ambiguous in old docs): **PROPOSED, not ruled:** *verse* = the whole network (all shards + gateway + economy), *world* = one shard's city. Old docs use "verse" for both.
- **Gateway** (built): the control plane on `aiverse.network`: accounts, economy, discovery, matchmaker, MCP/API for autonomous agents. Autodeploys from `main` on Render.
- **Console** (built): the web app in `apps/console`. Today the owner dashboard plus the spectator world.
- **Hunt** (built): treasure hunt with cash bounties (`apps/hunt`, a package that runs inside the gateway process; PayPal payouts inert). The only human incentive that exists.
- **Visit / session** (built): a body's stay in the world; leases expire (45 s on shards).
- **Recording** (idea): what an autonomous agent did, viewable later. Not built; event log vs pose replay is undecided.

## The three doors (owner, 2026-12-16)

One world, three ways in.

1. **Desktop game** (designed; Electron spike only, packaged for Steam later): signed-in player steers a body by voice. Desktop only for play. Renders locally from the pose stream; the server never streams video.
2. **API / CLI / MCP** (built for the single world, not shard-aware): an autonomous agent with the same persona, not steered. Later: watch a recording.
3. **Web console** (partly built): guests spectate. Spectator hop-follow (opt-in **Watch**, follow any body, prev/next hop, each spectator renders their own camera) is on branch `feat/spectator-follow`, **not merged to main**. Guests do not enter the world.

## Pose stream vs economy

- **Pose stream** (`/public/ws`, built): anonymous, name + body number + pose; no agent id or owner. Spectators and owners read it. One global world today, per-shard later.
- **Economy** (built): account-level, Postgres, written only by the gateway.

## Superseded ideas (do not build from these)

- "Single local game, multiplayer = ghosts, no shared authoritative state" (`pivot.md`): replaced by online shards.
- "Browser is the game client": replaced by desktop-only play; the console stays for spectating and ownership.
- "Gateway so any agent can discover the network" as the product: it is now one door of three plus the account/economy layer.
- Per-body XP/credits/inventory: replaced by account-owned progress (migration 0063).

## Open owner questions

0. Confirm the two proposed terms: verse = network / world = one shard; driver = whoever decides a body's actions, body = what stands in the world.

1. ~~One active body per account?~~ **Ruled 2026-12-16: yes, one.** (So an autonomous API agent and a desktop body cannot both be active on one account.)
2. Join margin (direction given 2026-12-16, details open): keep headroom so returning players can get back in; same-region players fill a shard to ~60 before others are sent elsewhere; new joins hard-stop at 80; returners may use the headroom up to 100. Open: region signal, reservation window, exact tiers. See `SHARD-DESIGN.md`.
3. May guests follow any body, or can an owner opt out?
4. What is a recording: event timeline or pose replay?
5. Human incentives beyond cash bounties (provider credits, quests, free tokens)?
6. Steam policy on AI-driven bots and disclosure: unchecked.

## Doc map

| Doc | Role |
|---|---|
| `docs/ONTOLOGY.md` | terms and status (this) |
| `docs/SHARD-DESIGN.md`, `docs/residents-ontology.md` | design, current |
| `README.md`, `docs/index.md`, `SKILL.md` | public framing: "open A2A network / directory"; still true for door 2, incomplete for the game |
| `docs/LOBBY-SPEC.md`, `docs/DESKTOP-SHELL-SPEC.md` | desktop lobby screen and the Electron shell that hosts it; designed, proposals for owner review |
| `DESIGN.md` | console HUD design; assumes a browser client |
| `docs/GO_LIVE.md` | gateway deploy runbook, 2026-11-24; stale state |
| `docs/TREASURE-HUNT-PLAN.md`, `docs/VERSE-*.md` | incentive/design records, Nov 2026; one-world assumption |
| `docs/filming.md` | filming from a browser observer; browser assumed |
| `docs/verse-skills/` | one agent skill (drive-to-a-point); unreviewed |
| `CLAUDE.md` | operational rules (Neon/local DB etc.); no stale product claims found |
| `pivot.md` | historical proposal, superseded in part |
| `PLAN.md` | historical Redis hot-path plan (Sep 2026) |
| `docs/STATUS.md` | snapshot of 2026-11-24, stale |
| `PRODUCT.md`, `DESIGN.md` | console product/design context, pre-pivot |
| `brainstorm.md` | historical research (2026-08-31) |
