# Lobby spec (desktop door)

Status: **designed** (this document; no code). Written 2026-12-16 as a proposal for the owner to review. It follows the vocabulary in `docs/ONTOLOGY.md`: the product says *body*, the code says `agent`; an *account* is an `owners` row; a *shard* is one world.

## Purpose

The lobby is the first screen a signed-in player sees in the desktop app (door 1 in `docs/ONTOLOGY.md`). It answers three questions: who am I, which body do I steer, and where do I go. It ends in one primary action, **Enter the Verse**, which joins a shard and starts play.

The style reference is a game-launcher home screen: a left navigation rail, a top bar with search, currency and avatar, a hero with one large call to action, a row of cards, and a side panel. We borrow the layout and the look. We do not borrow features Aiverse does not have.

## Fences

- The lobby is for the desktop door. The web console keeps its current role (spectating and ownership) and does not get the lobby.
- The Electron window loads `apps/console` unchanged. Desktop-only parts (the Steam overlay, native window controls) sit behind a preload bridge and are absent in the browser. Today the repo only has Electron spikes (`spike/test-electron`, `spike/test-body-electron`), so the shell itself is a separate piece of work and is not specified here.
- Every element shows real data or is not built. No placeholder cards, no invented counts.
- Account and economy data comes from the gateway only. The pose stream stays anonymous, as in the ontology.

## Layout

Four regions on a dark background with one hero image.

1. **Left rail.** Logo and these destinations: Home, Bodies, Map, Settings. Friends, Store, Events, Create, Games and Pro are not shown, because none exists. A destination is added to the rail in the same change that builds it.
2. **Top bar.** Search field (see "Search" below), account chip (credits and level), notifications bell (see "Notifications"), avatar menu (sign out, change password, delete account, which already exist as console modals).
3. **Hero.** A live render of the active body, a welcome line using the account display name, and the **Enter the Verse** button.
4. **Cards and side panel.** A "Where to go" row of shard cards, and a "Your body" panel on the right.

## Elements and their data sources

| Element | Shows | Source today | Gap |
|---|---|---|---|
| Account name | `displayName` or email | `GET /owners/me` | none |
| Credits and level chip | account credits, XP, level | owner progress via `progress(agentId)` in `verseProgress.ts` (sum over the account's ledger); level from `levelInfo` | done: `GET /owners/progress` (owner session) returns `{credits, xp, level, nextLevelXp}`; the UI chip is still to build |
| Body list and active body | name, status, killed or paused | `GET /owners/agents` | none. One active body per account (ruled 2026-12-16) |
| Enter the Verse | joins a shard and returns the shard to connect to | `POST /shards/join` `{agentId, forceNew?}` | route exists but is mounted only when `AIVERSE_SHARDS_MODE=1` and nothing registers shard hosts yet. Responses: `joined`, 409 (for example `body retired`), 503 `all_full` |
| Shard cards | shard name, player count, whether open | none | done: `GET /shards` (owner session) returns `{shards: [{id, population, softCap, hardCap, open}]}`; the list is empty until a shard host registers, so the UI shows one card for the single world meanwhile. Shard names and region are not in the directory yet; the cards show the id |
| Search | places and bodies | `GET /world/places` for named places | bodies need a public name list. Cut from the first version if not ready |
| Notifications | owner events | `GET /owners/console-events` | decide which event kinds count. Cut from the first version if not ready | Done: bell with unread count and clear, on the existing endpoint. Search stays cut: `GET /world/places` needs an agent session, not an owner one.
| Hero body render | the active body's mesh and outfit | the console's existing body rendering in `features/world` | a static pose and studio light, no world load, so the lobby stays fast |
| Network stats strip (optional) | agents and activity totals | `GET /owners/network/stats` | none |

Join rules the UI must respect (from `docs/SHARD-DESIGN.md`): new joins stop at 80 players, returning players may use headroom up to 100, and a body returns to its last shard when it can. The lobby never lets a player pick a full shard.

## States

- **No body yet:** the hero shows a create-body step. The Enter button is disabled with one sentence of explanation.
- **Body retired or paused:** Enter is disabled and the panel says why. (`409 body retired` from the join route.)
- **All shards full (503):** Enter shows a retry with a clear message and does not loop.
- **Join in progress:** the button becomes a progress state. A double click must not send two joins.
- **Offline or gateway down:** cached account name only, Enter disabled.
- **Email not verified:** show the existing verification prompt; do not hide it behind the hero.

## Look and tokens

- Palette: dark violet to deep blue gradient, glass panels (translucent fill, blur, one-pixel light border), one saturated accent for the primary button, rounded cards.
- Add lobby tokens to `apps/console/src/index.css`, next to the existing `--hud-*` tokens, as `--lobby-*`. Do not add a second stylesheet theme. The existing `hudTokens.test.ts` reads `src/index.css` and checks text contrast against the translucent panel over white; the lobby tokens get the same contrast test, with text over the glass panel over both the darkest and lightest hero pixels.
- Reduced motion: respect `prefers-reduced-motion` and drop the hero glow animation.
- Keyboard: every control reachable by Tab, Enter on the focused primary action. Gamepad is out of scope for the first version.
- Minimum window size: 1280 by 720.

## Where it sits in the app

`apps/console/src/App.tsx` switches on a `view` state ("world", "public", "docs", "verse" and so on). The lobby is a new `view` that an authenticated desktop session lands on instead of `world`. The browser keeps its current default. Detecting the desktop door should use the preload bridge flag, not the user agent.

## Overlap with open work (measured 2026-12-16 by file list, not by reading diffs)

- PR #374 (Field HUD) and PR #267 (narration) both edit `App.tsx`, `GlbWorld.tsx`, `lib/consoleWs.ts` and `gateway/src/ws/events.ts`. The lobby adds a `view` to `App.tsx`, so it collides with both. Build it after #374 merges, or on top of the rebased #374 branch.
- #374 replaces `ManageAgentsModal` with the character sheet when the HUD is on. The lobby's "Your body" panel should link to that sheet, not duplicate the modal.
- Nothing in the lobby needs `gateway/src/ws/events.ts`.

## Build order

1. Owner-authenticated read for credits, XP and level (gateway, with a test).
2. Lobby screen with the real elements only: account chip, active body, hero render, Enter button wired to `/shards/join`, all states above. Vitest for each state.
3. Shard list endpoint, then the shard cards.
4. Desktop detection through the preload bridge, and the `view` switch in `App.tsx`.
5. Search and notifications, if still wanted.

## Open questions for the owner

1. Is Home the only lobby screen, or do Bodies and Map get their own screens in version one? (Default: Home only; Bodies opens the existing character sheet, Map opens the world map.)
2. May the hero show the active body live, or should it be a still image? (Default: live render with a static pose.)
3. Credits chip: credits, XP and level together, or credits only? (Default: credits and level, XP as a tooltip.)
4. Should the lobby wait for #374 to merge? (Default: yes.)
5. Steam policy on AI-driven bodies and disclosure is still unchecked (ontology open question 6). It may change what the lobby must say about the active body's driver.
