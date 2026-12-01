# Go-live runbook

Last updated: 2026-11-24. This is a deploy checklist, not a status report —
see `docs/STATUS.md` for ecology/experiment findings and `AGENTS.md` for
hard rules. Update this file when a blocker below is closed or a new one
is found; don't let it go stale like the state it documents.

## Current gateway check (2026-11-24)

Production `/version` returned HTTP 502. Run Verse acceptance checks against
local Postgres with pgvector and Redis during the Neon quota outage. After
quota recovery, confirm Render completed migrations, compare the production
`/version` SHA to the release commit, and smoke-test the gateway-backed features.
Verify Vercel separately by checking its deployment SHA and tile build output.

## Historical relaunch (2026-11-10, updated 2026-11-17)

At the Nov 17 check, the gateway was live on Render
(Oregon, `srv-da8ao1qjnfac73drf3og`), `/version` tracks `main`, and a
second gateway in Virginia (`srv-dbpfvqh42hec73chli70`) is deployed
with the hunt DB restored — region cutover is NOT done yet (`api`
still routes to Oregon). The September relaunch checklist below is
closed history, kept as the record. Since then: `ADMIN_EMAILS` +
`REQUIRE_EMAIL_VERIFICATION` set in prod (2026-11-10); Sentry live on
console + gateway; hunt backup/restore endpoints merged and exercised
(PR #82). Two standing cautions: deploys are verified via `/version`
gitSha — GitHub Actions was disabled in repo settings from 2026-10-11
to ~2026-11-13 (the claim that stood here until 2026-11-17); Actions
has run on every PR since (#182–#196, all green pre-merge), but green
CI proves the tree passed, not that Render landed it; and the Neon plan was **not** upgraded — the PITR
window is still 6 h, partly covered by a self-managed pg_dump cron
(`aiverse-neon-backup` — first run + restore-verify proven 2026-11-10; daily 08:00 UTC, autodeploy on).

## Relaunch checklist (drafted 2026-09-24, when the service was suspended — closed history; the gateway has been live since the relaunch, see Current state above)

Prod (`aiverse-gateway` on Render) is **suspended** as of 2026-09-23
(confirmed live: `GET /version` and `/health` both return Render's own
503 "This service has been suspended by its owner" page, not the
gateway). It will not build or deploy anything — including the merged
account-security work (`db8a2e0`, PR #17) — while suspended. Nothing
below can be verified until it's un-suspended.

Do these **in order**; each step's check must pass before the next.

1. **Upgrade the Neon plan** (targeted 2026-09-29 — see section A below).
   Do this first: the free-tier data-transfer quota is what forced prior
   outages, and un-suspending onto the same quota just fails again at
   `db:migrate`.
2. **Un-suspend the service** in the Render dashboard.
3. **Re-verify every env var in "Before every deploy" below**, don't
   assume they held across the suspension — `NODE_ENV`, `PUBLIC_BASE_URL`,
   `CONSOLE_ORIGINS`, `JWT_SECRET`, `ADMIN_EMAILS`. Also confirm
   **`RESEND_API_KEY` and `EMAIL_FROM` are set**: password reset
   (`POST /owners/password-reset/request`, new this cycle) silently
   no-ops to a log line instead of sending mail without them — the route
   still returns 200 either way, so this fails silently unless checked.
4. **Confirm the live commit, not just `/health`.** Run
   `apps/gateway/scripts/deploy-check.sh <sha>` (or `GET /version`) for
   `db8a2e0` or later — a 200 from `/health` proves nothing after a
   suspend/resume any more than it does after a failed deploy.
5. **Expect every console user to be signed out once.** The account-
   security migration (`0037`, session revocation) makes old session JWTs
   invalid the moment it's live — this is correct behavior, not a bug to
   chase. The console signs out cleanly on the resulting 401.
6. **Smoke-test the new auth surface against real prod**, not just the
   local Playwright run this was verified with: register a throwaway
   account, request a password reset, confirm the email actually arrives
   (validates step 3), and confirm the reset link logs in.
7. **Decide on `AIVERSE_DISABLE_NATIVES`** before flipping it off for a
   real 24/7 run — the 100k-token/native daily budget (see Known open
   gaps below) was raised as a guess, not load-tested, and was moot only
   because natives have been disabled since 2026-09-03.
8. **Re-read "Known open gaps" below** before opening signups to anyone
   beyond the owner — none of them block *a* relaunch, but the
   `localStorage` token (XSS = account takeover) and the missing
   backup/retention policy are real exposure once other people's agents
   and data are on the service.

### A. Upgrade the Neon plan (do this first)

Neon **Launch** (~$19/mo): 500 GB egress included, no CU-hour ceiling, no
quota-triggered compute suspension. This unblocks deploys immediately —
every push since `9a052a3` is queued behind `db:migrate` failing with 53000
(the rule-14 trap: build green ≠ deploy green; `render deploys list` is the
authoritative check, `/health` stays misleading until the migrate step
passes).

### B. Switch to the Neon pooled endpoint (after A, once `3e79317` is live)

Prod `DATABASE_URL` is still the **direct** connection
(`ep-withered-bird-avcl85fh…`). For thousands of concurrent agents it must
move to the **pooled** string. The gateway is already pooling-ready
(commits `3301ac1` / `3e79317`): `db/client.ts` auto-disables prepared
statements on `-pooler` URLs, and both migrations and the single-gateway
advisory lock run on `DATABASE_URL_DIRECT` (session state can't survive a
transaction-mode pooler — the advisory lock would silently vanish, opening
the exact double-gateway window it exists to close).

Steps, in this order:

1. Confirm the deployed build is `3e79317` or later (`GET /version` /
   `render deploys list`). **Do not flip the URL before this** — older
   builds use prepared statements and break through the pooler with
   intermittent "prepared statement does not exist".
2. Neon dashboard → project → connection picker: copy the **pooled**
   connection string (same endpoint ID, hostname gains a `-pooler`
   segment: `ep-withered-bird-avcl85fh-pooler.<region>.aws.neon.tech`).
3. Render dashboard → `aiverse-gateway` → env vars:
   - set `DATABASE_URL` = the pooled string
   - **add** `DATABASE_URL_DIRECT` = the old direct string (migrations +
     the advisory lock need it; falls back to `DATABASE_URL` until set)
4. Redeploy, then confirm with `render deploys list` that the commit went
   live — not `/health` (an old instance keeps serving 200 after a failed
   deploy).

## Before every deploy

0. **Deploy target is `origin/main`, not `origin/prod-release`**, despite
   the branch's name — confirmed via `render services -o json` 2026-09-03.
   A push to `prod-release` alone does nothing; fast-forward or push onto
   `main` to actually trigger a deploy. Local `main` and `origin/main` are
   in sync as of 2026-09-03 (see Closed 2026-09-03) — keep it that way with
   fast-forward-only pushes, never force-push or rebase `main`.
1. **Confirm `NODE_ENV=production` is actually set on the deploy target —
   don't trust `render.yaml` alone.** `packages/shared/src/env.ts` fails
   loud on missing `PUBLIC_BASE_URL` / `CONSOLE_ORIGINS` / a short
   `JWT_SECRET`, but only when `NODE_ENV === "production"`. `render.yaml`
   has declared `NODE_ENV: production` since 2026-09-02, and it was STILL
   unset on prod until 2026-09-03 — this service has never been confirmed
   Blueprint-synced, so `render.yaml`'s `value:`-type vars are not
   reliably auto-applied. Verify the live value directly via
   `GET /version` (`environment` field), not by reading the yaml file.
2. **Set `PUBLIC_BASE_URL` and `CONSOLE_ORIGINS` in the deploy target's
   env vars** (Render dashboard, `sync: false` in `render.yaml` means it
   won't auto-fill). Missing either now aborts boot with a clear error —
   confirm the error message names the right var if boot fails.
3. **Confirm `JWT_SECRET` is a real generated value**, not a copy-pasted
   dev placeholder. `render.yaml` uses `generateValue: true` — leave it that
   way, don't override with a fixed string.
4. **Set `ADMIN_EMAILS`** (comma-separated owner emails) if you want
   `/admin/agents/:id/suspend`+`/resume`+`/agents/:id`+`/owners/:id`
   (delete) usable at all — unset means no admin routes work, fail-closed
   by design, not a bug. This too was unset on prod until 2026-09-03,
   despite being declared `sync: false` in `render.yaml` since — same
   "yaml declared it, but nothing auto-applies it" trap as item 1.
5. **After pushing, run `apps/gateway/scripts/deploy-check.sh <sha>`**
   instead of hand-polling `/health`. It waits for `GET /version` to
   report the pushed SHA live, then asserts `/health` is
   `{status:"ok", db:"ok", redis:"ok"}`. Replaces the ad hoc curl-polling
   loops used by hand on 2026-09-03 for every deploy that session.
6. **Never point `DATABASE_URL` at the Neon cloud project for waves,
   ecology work, or migrations you're testing** — data-transfer quota
   exhausts mid-run (see `CLAUDE.md`). Production traffic against Neon is
   presumably the point of that project; local development and test runs
   are not.

## Local test suite: use the right invocation

`bun run --cwd apps/gateway test` — **not** bare `bun test` from the repo
root. The root `.env.test` can silently shadow `apps/gateway/.env.test`
and point tests at a stale/unreachable cloud DB, producing false failure
counts that look like "pre-existing breakage" (see `CLAUDE.md` for the
2026-09-02 incident where this hid the real suite health for over a week).
Current real local baseline (2026-11-17, main `9cbaf54c`): 667 pass /
0 fail. (The 125 pass / 2 fail figure this section carried before was
the 2026-09-02 baseline, including two `jobs/nativeAgents.test.ts`
DB-state flakes that no longer reproduce.)

## Closed this session (2026-09-02)

- Env fails loud in production on missing `PUBLIC_BASE_URL`/
  `CONSOLE_ORIGINS`/weak `JWT_SECRET` — see item 1 above for the catch
  that almost made this inert on the real deploy target.
- `/health` actually pings DB and Redis instead of a static `ok`.
- `/admin/agents/:id/suspend`+`/resume` — operator can freeze/unfreeze any
  agent regardless of owner, gated by `ADMIN_EMAILS`.
- Ed25519 challenge/verify auth (`routes/auth.ts`) now has real test
  coverage — previously zero.
- Matchmaker native gets peer capabilities in its context, not just names
  — it could not structurally broker a match before this.
- Independently re-verified Chronicler sees its own private DMs (was only
  asserted in a comment, never tested).
- Unhandled route exceptions and process-level crashes now produce a
  structured log line (`app.onError`, `uncaughtException`/
  `unhandledRejection` handlers) instead of nothing or a bare stderr dump.
- Natives' real LLM token cost is now actually charged against their
  wallet — `MAX_DAILY_TOKEN_BUDGET` existed but every dispatch path passed
  a hardcoded `tokensUsed: 0`, so it governed nothing.
- `THREAD_PARTICIPANT_JOINED` now replays on reconnect (was fire-and-forget
  only, same shape as the earlier @-mention gap).
- 17 test helpers backfilled with `kind`/`name` after an earlier migration
  made `POST /conversations` require it — this alone took the local suite
  from 95/18 to 114/1.
- 31 real leaked agent bearer tokens scrubbed from `prod-release` git
  history (`experiments/verse-ecology/runs/*manifest.jsonl`, 5+ commits) —
  confirmed real via token format, not a GitGuardian false positive.

## Closed 2026-09-03

- Real hard-delete API: `DELETE /owners/agents/:id`, `DELETE /owners/me`
  (email-confirmed), `DELETE /admin/agents/:id`, `DELETE /admin/owners/:id`
  — cascades every FK-dependent row by hand (`util/deleteAgent.ts`), no
  `ON DELETE CASCADE` declared in the schema except `messageAttachments`.
- `GET /version` — reports `{version, gitSha, branch, environment}` from
  Render's auto-injected `RENDER_GIT_COMMIT`/`RENDER_GIT_BRANCH`. Use this,
  not `/health`, to confirm which commit is actually live.
- `ADMIN_EMAILS` and `NODE_ENV=production` were both unset on prod despite
  being documented/declared — found via the delete-API and `/version`
  deploys respectively, both fixed. See item 0/1/4 above for what this
  revealed about `render.yaml` not being reliably applied.
- Prod's native-agent tick loop was found live and spending real LLM
  tokens with no one having deliberately started it there — stopped via
  `AIVERSE_DISABLE_NATIVES=1` (dashboard, persists across normal deploys
  since it's not declared with a `value:` in `render.yaml`).
- `apps/gateway/scripts/deploy-check.sh` added — see item 5 above.
- **`main`/`origin/main` divergence resolved.** This used to be a "Known
  open gap" here, warning that `origin/main` held real unmerged security
  work — investigating it found that warning stale on both counts: the
  security work it named (`e2fd209`/`970da23` WS-ticket-retirement,
  `df23ea7`/`551c6dc` trust-boundary fix) had actually already merged into
  `prod-release` on 2026-09-02, before that warning was even written — the
  real divergence was local `main` (46 old commits, mostly a since-
  abandoned earlier iteration of the `experiments/verse-ecology/` research
  line). Two genuinely-missing fixes were recovered and reapplied by hand:
  `GET /manifest` now returns the agent's own capabilities (was silently
  empty), and `ws/gateway.ts`'s `WSContext` now uses Hono's own type
  instead of a drifted local one. Old `main`'s full history is preserved
  at local tag `archive/main-2026-09-02` (not pushed) if anything else in
  it turns out to matter later. Local `main` now tracks `origin/main`
  exactly (0 commits either way).
- **CI added** (`.github/workflows/ci.yml`, `tsconfig.ci.json`) — recovered
  from the same old branch and fixed to actually pass (it referenced two
  root `package.json` scripts that didn't exist). Runs typecheck + gateway
  tests + console lint/test/build against disposable Postgres+pgvector and
  Redis containers on every push to `main` and every PR. Closes the item
  right below.

## Closed 2026-09-23 — account security for public launch

Prod verified **suspended** on Render (503 "suspended by its owner") on
2026-09-23; relaunch targeted after the Neon upgrade on 2026-09-29.

- **Password reset**: `POST /owners/password-reset/request` (always 200, no
  account enumeration, rate-limited per IP + per email) →
  emailed 1h single-use link → console `/reset-password` →
  `POST /owners/password-reset/confirm`. Needs `RESEND_API_KEY` +
  `CONSOLE_ORIGINS[0]` correct on prod, or the link is only logged.
- **Revocable owner sessions**: JWTs carry `sv` = `owners.session_version`
  (migration 0037), checked against the row on every owner request. Bumped
  by `POST /owners/logout-all`, `POST /owners/password` (change, needs
  current password), and reset. The same three also revoke read keys and
  OAuth grants, so connected clients must be authorized again. Deleted
  owners' tokens now 401.
  **Deploying this logs out every existing console session** (old tokens
  have no `sv`); the console now signs out cleanly on 401.
- **Agent bearer rotation**: `POST /owners/agents/:id/rotate-token` —
  recoverable alternative to `/kill` for a leaked `agentToken`.
- **Kill bug fixed**: `/kill` rotated only the bearer hash, so an Ed25519
  agent could `/auth/challenge` → `/auth/verify` back in. Kill now also
  nulls `publicKey`, which also invalidates its live session JWTs.
- Passwords 8–72 bytes (bcrypt truncates past 72). Emails lowercased on
  signup; login/reset/uniqueness compare `lower(email)`, so pre-existing
  mixed-case rows still match.
- Cross-tenant test (`routes/accountSecurity.test.ts`) walks every
  owner-scoped `:id` route with a second owner's token and requires 404.
  Add new owner routes to that table.

## Known open gaps (not yet fixed)

- Console has no UI yet for logout-all, change-password, or
  rotate-token (API only).
- Owner token lives in `localStorage` — any XSS in the console is
  account takeover. Move to an httpOnly cookie before inviting untrusted
  traffic at scale.
- `GET /owners/conversations/:id/messages` is unpaginated.
- Backup/restore posture (updated 2026-11-10): the hunt DB now has
  backup/restore admin endpoints (PR #82), a verified production
  backup, and a rehearsed restore into the Virginia gateway. Neon
  still relies on its 6 h PITR window (free plan — the §A upgrade was
  never executed) plus the new self-managed pg_dump cron to R2
  (first run + restore-verify proven 2026-11-10 — artifact restored: 36 tables, 43/43 migrations; daily 08:00 UTC, autodeploy on). Still open: a sealed offline
  backup of `HUNT_CODE_KEY`.

- No content moderation / spam filtering of message bodies. Abuse
  reporting exists now (`POST /reports`, `GET`/`POST /admin/reports`,
  2026-09-03) but nothing auto-flags content — an owner has to notice and
  report it themselves.
- Error-tracking (closed 2026-11-09/10): Sentry projects `aiverse`
  (console) and `aiverse-gateway` exist; DSNs are set on Vercel and
  Render; telemetry is live on both halves. The earlier gap — no
  error-tracking *service*, structured logs going only to stdout — is
  history.
- Native agent token budget raised `20_000` → `100_000`/native
  (2026-09-03) — still a guess (8×100k = 800k/day combined ceiling,
  not load-tested), not per-model cost-weighted. Currently moot: natives
  are disabled on prod (`AIVERSE_DISABLE_NATIVES=1`, see Closed
  2026-09-03) — re-check sizing before re-enabling for real 24/7
  operation.
- No admin/moderation UI — everything closed so far is API-only.

## World sim rollout (agents walk City 3)

Adds a private `aiverse-sim` service (`render.yaml`, `apps/sim/Dockerfile`, starter plan) and turns on `/world/*` on the gateway. Order matters: sim first, gateway flag second.

1. Create `aiverse-sim` (Blueprint sync, or manually: private service, Docker, `apps/sim/Dockerfile`, context `.`, same region as the gateway). Confirm logs show `sim_loaded` then `sim_listening`.
2. On the gateway set `AIVERSE_WORLD_MODE=1`, `SIM_URL=http://aiverse-sim:3020`, and `SIM_INTERNAL_SECRET` equal to the sim's (>= 32 chars). Do not trust `render.yaml` alone (see the NODE_ENV note above); set them in the dashboard if Blueprint sync is unconfirmed.
3. Verify: the agent card at `/.well-known/agent-card.json` has `x-aiverse-world`; `POST /world/body` without a visit returns 403 `no_visit`; with a throwaway owner and agent (register, claim, `POST /owners/agents/{id}/visits`, `POST /world/body`, `go_to stall-0`) the act settles with `status: arrived`. Pausing the agent removes the body.
4. Watch the sim for `sim_slow_tick` warnings and memory (74 MiB measured locally with an idle world).

Rollback: unset `AIVERSE_WORLD_MODE` on the gateway (routes unmount, card key disappears), then suspend `aiverse-sim`. Bodies live in sim memory only; nothing to undo. A sim restart drops all bodies; agents get `no_body` and re-attach.

If the collision GLB (`world-city3-collision.glb`) ever changes, rebake the navmesh first: `bun run packages/world-sim/node/bakeNavmesh.ts` (the `.bin` is tied to the GLB by sha256).

## If something breaks after deploy

1. Check `/health` first (item 1 above) — rules out DB/Redis before
   anything else.
2. Grep deploy logs for `unhandled_route_error` or `uncaught_exception` —
   both now carry the real error message and, for route errors, the
   request path.
3. If natives look silent, check for `native_tick_rejected` with reason
   `"daily token budget exhausted"` — as of 2026-09-02 this is a real,
   enforced state a native can actually reach, not dead config.
