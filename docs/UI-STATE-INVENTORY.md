# UI state inventory: desktop game + web console

Status: DRAFT for owner review. Written 2026-12-16 from the code on `main` (1c8c463) plus decisions in the pivot/shard threads. Nothing here is implemented.

## 1. Decisions this rests on

| Decision | Source | Effect on UI |
|---|---|---|
| Play is desktop-only (Electron); browser keeps the web console | owner, 2026-12-16 | No playable-browser states. Web owns account, agents, keys, spectate/share. |
| Online-only, shards hard-capped at 100 bodies (soft 80 for new joins), same-shard rejoin | owner | Shard-full, reconnect and rejoin states are mandatory. |
| Global inventory/credits/XP in Postgres, stall stock per shard | owner / SHARD-DESIGN.md | Out-of-stock is shard-local; credits errors are global. |
| Voice steers the body | pivot.md | Mic and ASR states are core, not edge cases. |

**Decided:** sign-in is an own account (email + password) through the system browser with OAuth PKCE and a loopback redirect (see 5.2).

**Still open (they change this doc):** where models come from (BYO keys vs hosted), Windows-only vs Windows+Mac for v1, controller/Steam Deck support. States marked `[Q]` depend on these.

## 2. What exists today (apps/console)

- **Toasts** (`lib/toast.ts`, `components/ToastStack.tsx`): 3 kinds (`error`, `success`, `attention`), 4 s auto-dismiss, identical messages de-duplicated, manual dismiss, `role="alert"` for errors only. No actions, no persistence, no queue limit.
- **Error mapping** (`lib/api.ts` `describeError`): 429 → attention "Rate limited"; 5xx → attention "Gateway is temporarily unavailable"; 401 `session_ended` → attention + global session-ended event; 403 `email_not_verified` → attention with next step; other 403 → error "Not authorized"; anything else shows the raw server message.
- **Session end** is handled globally (`SESSION_ENDED_EVENT`), and auth pages exist: `AuthScreen`, `VerifyEmailPage`, `ResetPasswordPage`, `ClaimPage`, `OAuthConsentPage`, change-password and delete-account modals.
- `ErrorBoundary` wraps the app; `Suspense` fallback is `null` (blank screen while loading).

### Gaps found (all real, from the code)

1. **WebSocket drops are invisible.** `lib/consoleWs.ts` records `ws.close` / `ws.error` / `ws.ticket_error` as telemetry only. There is no reconnect, no retry and no UI. A gateway deploy (Render ends WebSockets on instance replacement) leaves a silently dead socket. This is the highest-impact gap for an online game.
2. **No loading states.** Suspense fallback is `null`; the only text is "Places are still loading…". The world-load experience is undesigned.
3. **No microphone code at all** (only the recorder comment saying no mic is needed). Permission, device and ASR states are entirely new.
4. **4 s toasts are too short and non-actionable** for errors that need a choice (reconnect, retry, open settings).
5. **Raw server messages** reach users for non-mapped errors (`return { message: err.message }`), e.g. snake_case codes.
6. **Browser-only assumptions** in auth: email links and OAuth consent are web URLs; the desktop app needs a hand-off (deep link / system browser) (decided: own account, see 5.2).

## 3. Alert tiers (proposal)

Keep the existing toast system; add tiers rather than a second system.

| Tier | Use | Behaviour | Exists? |
|---|---|---|---|
| T1 Toast | Result of an action (success/attention/error) | auto-dismiss; errors ≥ 8 s | yes (4 s) |
| T2 Banner | Ongoing condition (reconnecting, mic muted, degraded) | persists until the condition clears; no dismiss | new |
| T3 Blocking modal | Needs a choice (shard full, update required, session ended) | focus-trapped, explicit buttons | partly (modals) |
| T4 Full screen | Cannot play (no network at launch, banned, unsupported GPU) | replaces the game view | new |

Copy rules: say what happened, what it means for the player, and the one next step; never show codes or raw server strings; one voice for success and failure.

## 4. Lifecycle state machine

```
Launch → Update check → Sign-in → First-run setup → Lobby → Loading → Playing ⇄ Paused
                                        ↑                              ↓
                                   (returning user skips)      Disconnected → Reconnecting → Playing | Lobby
Playing → Leave / Quit
```

## 5. States and alerts

Columns: **ID**, trigger, user sees (tier), recovery, owner (D desktop, W web console, G gateway), new or existing.

### 5.1 Launch and update
| ID | Trigger | Sees | Recovery | Own | New |
|---|---|---|---|---|---|
| L1 | App starting | Splash/logo (T4) | none | D | new |
| L2 | No network | "Can't reach AIverse. Check your connection." (T4) | Retry button; auto-retry | D | new |
| L3 | Gateway 5xx / maintenance | "AIverse is updating. Back soon." (T4) | auto-retry with backoff | D/G | new |
| L4 | Update available | "Updating…" progress (T3) | auto-restart | D | new |
| L5 | Update required (protocol or content-version mismatch with the shard) | "Update required to play online." (T3) | Update now (Steam depot update) | D/G | new |
| L8 | Content newer than the shard / shard newer than the app | blocked from joining with the version shown | update app, or wait for the shard rollout | G | new |
| L6 | GPU/WebGL unsupported or context lost | "Your graphics can't run AIverse." (T4) | link to requirements; context-lost → reload | D | new |
| L7 | Steam not running/not owned (rules unverified) | "Start Steam to play." (T4) | Retry | D | new |

### 5.2 Sign-in and account (decided: own account, email + password)

Flow: the app opens the **system browser** to the gateway's OAuth authorize page (OAuth 2.1, PKCE S256, public client, RFC 8252 loopback redirect on `127.0.0.1:<random port>`). The gateway returns a single-use code (60 s), the app exchanges it for access and refresh tokens, and stores only the refresh token with Electron `safeStorage`. The console WebSocket keeps using the existing 60 s one-time ticket. Sources: RFC 8252 and secondary write-ups (not yet checked against the RFC text).

| ID | Trigger | Sees | Recovery | Own | New |
|---|---|---|---|---|---|
| A1 | First launch / no stored refresh token | "Sign in to play" screen with one button (T4) | opens browser | D | new |
| A2 | Browser open, waiting for the callback | "Finish signing in in your browser…" with Cancel (T2/T4) | Cancel; Reopen browser; 5-minute timeout | D | new |
| A3 | Wrong credentials | shown on the web login page, not in the app | retry, reset link (web) | W | existing |
| A4 | Email not verified | web page: verify first; app stays at A2 | resend link (web); app retries | W | existing copy |
| A5 | Loopback port busy / redirect blocked | "Couldn't finish sign-in. Try again." (T3) | retry picks a new port | D | new |
| A6 | Callback code expired/reused/state mismatch | "Sign-in expired. Try again." (T3) | restart flow | D/G | new |
| A7 | Browser closed / user cancelled | back to A1 with attention toast | retry | D | new |
| A8 | Returning launch, refresh token valid | silent sign-in, brief splash | none | D | new |
| A9 | Refresh token revoked / expired (logout-all, password change) | "Your session ended, please sign in again." (T3) | back to A1 | D/G | message existing |
| A10 | OS keyring unavailable (`safeStorage`) | "Can't store sign-in securely on this device." (T3) | sign in each launch, never write plaintext | D | new |
| A11 | Account deleted/banned while playing | T4 "Account unavailable" | contact support link | G | new |
| A12 | Sign out from the pause menu | confirm, clear token, back to A1 | | D | new |
| A13 | Password changed / account deleted (web) | success toast on web; desktop gets A9 | | W | existing |

Decided: email + password only, no social login (no provider states). The app stays signed in across launches via the stored refresh token (A8). Steam ownership check is separate from the account (L7) and unverified against Valve's rules.

**Required changes this implies (not built):**
1. `/oauth/register` must accept loopback `http://127.0.0.1:<any port>` redirects (RFC 8252 requires any port); current allow-list unconfirmed.
2. Auth middleware (REST and the WS ticket exchange) must accept both the web owner token and desktop access tokens.
3. The authorize and consent pages need a desktop-aware copy ("Return to the AIverse app").
4. Revocation (`logout-all`, password change) must also invalidate desktop refresh-token families.

### 5.3 First-run setup
| ID | Trigger | Sees | Recovery | Own | New |
|---|---|---|---|---|---|
| S1 | Pick/customize character | setup screen | skip → default | D | new |
| S2 | Choose model source | "Hosted (included)" default, or "Use my own API key" (see 5.3b) | change later in settings | D | new |
| S4 | Mic permission prompt | explain-why screen before OS prompt (T3) | Allow | D | new |
| S5 | Mic denied | "Voice is off. Enable it in system settings." with Open settings (T2) | open OS settings; push-to-type fallback `[Q]` | D | new |
| S6 | No mic device / device lost | "No microphone found." (T2) | pick device, retry | D | new |
| S7 | Mic test passed | success toast with level meter | | D | new |

### 5.3b Models: hosted and bring-your-own key

Constraints from `pivot.md`: do not use a player's Claude/ChatGPT subscription logins (Anthropic Consumer Terms; OpenAI needs a partner program), so BYO means a **paid API key**. Voice commands use the grammar with no LLM, so a model outage or empty quota **must not stop steering**; it only affects talk and personality. Gateway rule 15 limits hosted calls to the owner-approved cheap OpenRouter list; expensive models are forbidden without the owner's word.

| ID | Trigger | Sees | Recovery | Own | New |
|---|---|---|---|---|---|
| M1 | Hosted selected (default) | usage meter in settings ("62% of this month") | switch to own key | D/G | new |
| M2 | Hosted usage at 80% | attention banner (T2), once per day | add own key | G | new |
| M3 | Hosted cap reached | T3: "You've used this month's included talk. Commands still work." | add key / wait for reset date | G | new |
| M4 | Paste own key | validating spinner, then "Key works" (success) | | D | new |
| M5 | Key invalid / revoked (401) | "That key was rejected by <provider>." | re-enter | D | new |
| M6 | Key out of credit / quota (402/429) | "<provider> says this key is out of credit." | top up; switch to hosted | D | new |
| M7 | Provider unreachable / timeout | attention: "Talk is slow right now." grammar steering continues | auto-retry; fallback model | D/G | new |
| M8 | Hosted provider outage | gateway falls back through its model list; if all fail, same as M7 | | G | new, fallback chain exists |
| M9 | Key storage unavailable (no keyring) | same as A10: key kept for this session only | | D | new |
| M10 | Switch source mid-game | applies on next utterance; toast "Now using your key" | | D | new |

**Proposal (needs your call): keep the player's key on their PC.** Store it with `safeStorage` and call the provider directly from the app, so the gateway never sees BYO keys (no secret-storage liability, lower latency). Cost: the agent brain for a body must then run in the app; autonomous resident NPCs (server-side) keep using hosted. If instead BYO calls go through our proxy, we hold secrets and must show M5/M6 from server errors.

**What would break:** a hosted per-player cap needs metering tied to the account (the existing wallet tracks token use for native agents, not per-owner monthly caps, to be confirmed); M3 needs the per-player counter to be global across shards; paid top-ups would raise the Steam payments question (unverified).

### 5.4 Lobby and shard join
| ID | Trigger | Sees | Recovery | Own | New |
|---|---|---|---|---|---|
| J1 | Finding a world | "Finding your world…" (T4) | cancel | D/G | new |
| J2 | Rejoin same shard | "Welcome back" toast | | G | new |
| J3 | Same shard full (≥100) | "Your world is full. Join a new one?" (T3) | accept new shard / wait | G | new |
| J4 | All shards full / capacity | "Worlds are full right now." (T3) | queue position, retry | G | new |
| J5 | Join timed out | attention + retry | retry | D | new |

### 5.5 Loading
| ID | Trigger | Sees | Recovery | Own | New |
|---|---|---|---|---|---|
| W1 | Loading local assets, then syncing world state from the shard | loading screen with progress + tips (T4); short wait is acceptable and wanted (owner) | | D | new |
| W2 | Minimap/location resolved | player sees where they are | | D | partly (#374 HUD map) |
| W3 | Local asset missing or corrupt | "Some game files are damaged." (T3) | Steam "Verify integrity of game files" | D | new |
| W4 | Spawn | fade-in | | D | new |

### 5.6 Playing
| ID | Trigger | Sees | Recovery | Own | New |
|---|---|---|---|---|---|
| P1 | Listening | mic indicator active (T2) | | D | new |
| P2 | Hearing / transcribing | live transcript | | D | new |
| P3 | Understood, acting | body acts; short confirmation | | D | new |
| P4 | Not understood | "Didn't catch that." | repeat; show text input | D | new |
| P5 | ASR/LLM timeout | attention: "Took too long. Try again." | retry | D/G | new |
| P6 | Body can't do it | specific reason (blocked, out of range, out of stock) | | G | new |
| P7 | Insufficient credits | error: "Not enough credits (have X, need Y)." | | G | new |
| P8 | Out of stock | "Sold out in this world." (stock is per shard) | | G | new |
| P9 | Purchase/pickup/level-up success | success toast; XP/credit gain toasts | | G | partly (#374 gains) |
| P10 | Rate limited | existing attention copy | auto | G | existing |
| P11 | Another player interaction/chat | chat ticker | | D | partly (#374) |
| P13 | Reaching a contested item (pickup, stall stock, bazaar item) | item highlights; "reaching…" while the body walks to it | | D | new |
| P14 | Won the item (body reached it first, server position) | success toast + item added to bag | | G | new |
| P15 | Someone else reached it first | attention toast: "Someone got there first." item disappears or shows as taken | pick another; no penalty | G | new |
| P16 | Claim in the 50-100 ms tie window | same as P13 until the server resolves; never shows win before the server confirms | | G | new |
| P12 | Kicked/idle timeout | "Removed for inactivity." (T3) | rejoin | G | new |

### 5.7 Connection
| ID | Trigger | Sees | Recovery | Own | New |
|---|---|---|---|---|---|
| C1 | Socket dropped | "Reconnecting…" (T2), controls frozen | auto-retry w/ jitter | D | **new, gap #1** |
| C2 | Reconnected to same shard | success toast | | D/G | new |
| C3 | Reconnect failed > N s | "Connection lost." (T3) | Retry / Quit | D | new |
| C4 | Server deploy ending shard | "Server restarting, reconnecting you." (T2) | auto-rejoin same shard | G | new; Render grace 30 s |
| C5 | Shard host died (body lost) | "Your world closed. Joining a new one." (T3) | rejoin another shard | G | new |
| C6 | High latency | latency indicator (T2) | | D | new |

### 5.8 Pause, settings, exit
| ID | Trigger | Sees | Recovery | Own | New |
|---|---|---|---|---|---|
| X1 | Pause menu | resume / settings / leave | | D | new |
| X2 | Settings (audio, mic device, graphics, keybinds, accessibility) | | | D | new |
| X3 | Leave world | confirm (T3) then return to lobby | | D | new |
| X4 | Quit | confirm if in a world | | D | new |
| X5 | Crash | recovery screen on next launch with "Send report" | | D | `ErrorBoundary` exists on web |

### 5.9 Web console (stays)
Agent management, API keys, connected clients, share/recorder, spectate, email verify/reset, OAuth consent: all existing screens. Changes needed: deep-link back into the desktop app; "Open in app" on share pages; spectate must not take a body slot.

## 6. What would break if we add these

- **P13-P16 fair contested pickups (decided: winner = body physically reaching it first, judged on server positions).** The shard sim collects claims in a short tick window (50-100 ms, tuning unmeasured), resolves ties deterministically, then writes the winner to `verse_pickup_claims` (the database stays the final arbiter). The client never shows a win before the server confirms. **Verified in code (main, 2026-12-16):** `POST /pickup` (`routes/world.ts` ~l.122) already requires a settled `interact` act from the sim whose `interactionPose` is within 1.2 m horizontally and 0.75 m vertically of the pickup, then `awardPickup` (`world/verseProgress.ts` ~l.81) does an exactly-once `insert ... onConflictDoNothing` into `verse_pickup_claims`. So the reach rule and exactly-once already exist. **The gap:** the winner is whoever's `POST /pickup` reaches the database first after their interact settled, not whoever reached first. `ActRecord` in `world-sim/src/worldService.ts` has `settledAt`, so the fix is likely to rank claimants by sim `settledAt` inside the claim window; whether that timestamp is exposed in the act the gateway reads is unconfirmed. Stall purchases (`agentStalls.ts`) are ordered by row-lock arrival, with no reach-time ordering. Bazaar delivery has no proximity check, so it needs the same server-side reach check. Lag compensation (rewinding positions) is not adopted: it costs memory/CPU on top of the tick limit and is unnecessary when winning is by physical arrival. Sources: Gambetta's netcode series, Edgegap lag-compensation overview; no published standard found for pickup fairness, so the window design is our own and needs playtesting.

- **C1/C4 reconnect** needs the gateway to accept a rejoin with the same identity and put the player in the same shard, and the console WS ticket is single-use (60 s), so each reconnect needs a fresh ticket.
- **J3/J4** need the shard allocator to expose "full" explicitly; the soft cap of 80 vs hard cap of 100 must be consistent in the client message.
- **P8 per-shard stock** requires the shard-aware `buyFromStall` from SHARD-DESIGN.md; until then the message would be wrong.
- **A5** needs a deep-link scheme registered per OS; macOS notarization and Windows signing are needed for it to work cleanly.
- **S5 voice fallback** changes the control scheme: if text/keyboard steering exists, every P-state needs both inputs.
- Reusing #374's HUD (stale, 243 commits behind) is unconfirmed; P9/P11/W2 assume it, or its successor.

## 6b. What shipping assets locally changes

- Loading is disk plus state sync, not a download, so W1 is shorter and its progress bar has two steps (local load, then shard sync).
- Every shard and every client need a compatible content version (L5/L8); a content change means a new Steam build and a rollout order (shards must stay backward-compatible during rollout, or players on the old build get L5).
- Install size is about 551 MB (`pivot.md`); unused districts should be trimmed before Steam.
- The asset licence audit in `pivot.md` blocks release (any non-commercial licence).
- Bandwidth per player drops to state only, which supports the earlier ~36 Mbps per 100-player shard estimate (measured on the sim, not on production hardware).

## 7. Next steps

1. Owner answers the three open questions (platforms, controller, and where the agent brain runs); sign-in and model source are decided.
2. Check Valve/Steamworks rules on account creation and purchases outside Steam (not yet verified).
3. Prototype C1: reconnect + banner in the Electron spike, measure rejoin time.
4. Wireframe the T3/T4 screens (loading, shard-full, reconnect) after steps 1–2.

## 8. Lobby and what players manage

Decisions (owner): no emotes yet; no unlock/purchase system yet; an account owns several bodies, like skins. In code, `agents.owner_id` already allows many agents per owner (`ownersAgents.ts` caps ownership at 100), so multi-body needs no schema change. Decided: XP, credits and inventory belong to the account (§8.4); a body is appearance + brain. Unclaimed agents earn nothing (owner ruling 2026-12-16; shipped in #466).

Reference: Fortnite's lobby (Play tab with party, top nav with Locker/Quests, settings top right, Locker presets). Sources are fan wiki and Epic docs, partly dated; not verified against the current client. Known complaint: cosmetics split across too many tabs, so keep it to two.

### 8.1 Lobby screen
| Area | Contents | Now |
|---|---|---|
| Center | selected body on a stage, **Play** button with world status (J1-J5) | new |
| Top nav | Play, Bodies, Inventory, Friends, Settings | new |
| Bodies | list of owned bodies (name, model, voice or autonomous), select, create, rename | new; backend exists |
| Inventory | bag, credits, XP | new (see 5.2 gaps) |
| Account | models/keys, usage, sign out | partly (web) |
| Friends/party | friends, invites, join a friend's world | later (not yet decided) |
| Emotes / Locker | **out of scope for now** | deferred |

### 8.2 States
| ID | Trigger | Sees | Recovery | Own |
|---|---|---|---|---|
| B1 | No bodies yet | "Create your first body" | create flow (S1) | D |
| B2 | Select body | stage swaps; Play enabled | | D |
| B3 | Body already in a world (other device) | "This body is already playing." (T3) | take over / pick another | G |
| B4 | Body limit reached | "You have 100 bodies." (T3) | delete one | G |
| B5 | Delete body | confirm; says what is lost | cancel | D/G |
| B6 | Rename invalid/taken | inline error | edit | G |

### 8.3 What would break
- B3 needs one-body-one-session enforcement; the Redis lease `shard:lease:{agentId}` in SHARD-DESIGN.md is the likely mechanism (not verified end to end).
- If inventory is per body, switching bodies changes the bag; if per account, items are shared and a body is only appearance + brain. Pick before building Inventory.
- Many bodies per account multiplies autonomous brains if all stay "online"; only the selected body should enter a world.
- Deferred emotes/Locker: when added they need assets, a gateway message, sim sync and an ownership table; nothing here blocks that.

### 8.4 Decision and schema plan: progress belongs to the account (owner)

Decision (owner, 2026-12-16): XP, credits and inventory belong to the account; bodies are interchangeable (appearance, voice, model, brain). Resident NPCs (unowned agents) have **no credits, XP or inventory at all**: they are loops with their own LLMs, not players.

**Today (read from code):** `verse_progress_events` PK `(agent_id, kind, source)`, FK to `agents` **ON DELETE CASCADE**; `verse_inventory.agent_id` also cascades; `verse_pickup_claims` keyed by `claimKey(agentId, pickup)`; credits and XP are sums of events (`progress()`); sales, stalls and bazaar debit per agent. `agents.owner_id` is nullable.

**Risks if built naively**
1. Deleting a body (B5) would cascade-delete its XP and items from the account. Must be decoupled first.
2. The once-per-agent pickup (`perAgent`) lets N bodies claim N times; it must key on the account.
3. Two bodies of one owner trading with each other is a free transfer; block or no-op it.
4. Rolling deploy: an old gateway build keeps writing rows without `owner_id` until it is replaced.
5. A sum across all of an owner's bodies per `progress()` call is slower than a single-key sum.

**Plan (expand, then contract; nothing applied to the live DB by itself)**
1. Define the subject: `subject_id = agents.owner_id`. One helper, `subjectOf(agentId)`, used by every ledger read and write; it returns null for an unowned agent, and then awards are no-ops and debits are refused (NPCs hold nothing). Unclaimed agents are unowned too, so they would also earn nothing until claimed; check this against the claim flow.
2. Migration A (expand, additive): add `subject_id uuid` to `verse_progress_events`, `verse_inventory` and `verse_pickup_claims`; backfill from `agents`; index `(subject_id, ...)`; add a unique index `(subject_id, kind, source)` alongside the old PK; change the agent FK from CASCADE to SET NULL (agent_id nullable). Old and new gateway builds both keep working.
3. Code: `progress`, `awardXp`, `awardPickup`, `claimKey`, `ownsCabinTea`, stall and sale and bazaar debits all go through `subjectOf`. Self-trade between bodies of one owner is rejected. Tests first (TDD): two bodies, one owner, shared balance; delete body keeps XP; pickup once per account.
4. Reconcile job: fill `subject_id` for rows an old build wrote during rollout, then verify no nulls.
5. Migration B (contract), later, after one clean release: make `subject_id` NOT NULL, drop the old PK.
6. Measure: `EXPLAIN` the new `progress()` on real data (not yet done; no read access). If slow, cache balance per subject (the deferred cached-balance step).

**Also breaks:** anything where an NPC buys, sells or earns (stalls, bazaar, pickups) needs an explicit no-wallet path; today those code paths assume every agent has a balance. **Open:** whether per-body memory/energy/wants stay per body (assumed yes); whether `agents.owner_id` can change (transfer a body to another account would move its history).

**Implemented (branch `db/account-progress`, migration 0063; not merged, not applied to any live DB).** Rulings added 2026-12-16: no body transfers between accounts at launch; deleting an account deletes its bodies **and** progress (supersedes the 2026-11-22 kill-and-keep decision).
- Surrogate PK `id` on `verse_progress_events` (the old `(agent_id, kind, source)` PK cannot hold a nullable `agent_id`); that triple stays as a unique index. Agent FK is SET NULL, so deleting a body keeps the account's ledger.
- A `BEFORE INSERT` trigger fills `subject_id` from `agents.owner_id`, so old gateway builds during the rolling deploy still write correct rows. Per-account uniqueness is enforced in code under a per-subject advisory lock, not by a global unique index.
- Per-agent pickup claims are re-keyed from body id to owner id (earliest claim kept). **Balances are grandfathered:** an account that already collected N per-body stipends keeps all N.
- Unowned agents (NPCs, and unclaimed external agents) read 0, earn nothing, and are refused at stalls, sales and pickups (`account_required`). **Open question for the owner: should unclaimed external agents earn and spend?** Not ruled.
- Still deferred: inventory reads and transfers by subject (deleting a single body still deletes its bag items), cached balances, `content_version` handshake, real-data `EXPLAIN`. Bazaar house-order delivery stays per body (the item sits in that body's bag).

### 8.5 Lobby v1 (built on `feat/lobby`, route `/lobby`)
Play, Bodies (select, create with inline errors) and Settings (volumes, sign out). Not built: rename (no gateway route), B3/B4/B5, shard join J1-J5 (no join API yet), Friends, emotes. Play opens the world; the world has no concept of an embodied body yet, so the selection is only stored (`aiverse.lobby.body`). Nothing sends the desktop app to `/lobby` yet.
