# Desktop shell spec (Electron app that hosts the lobby)

Status: **designed** (this document; no code). Written 2026-12-16 as a proposal for the owner to review. It is the companion to `docs/LOBBY-SPEC.md`: that file says what the lobby screen shows; this one says what app runs it. Terms follow `docs/ONTOLOGY.md` (door 1, the desktop game).

## What exists today

Only spikes, all under `spike/`, none shippable:

- `spike/test-electron`: Electron's main process spawns the native `ptts` speech binary. The window is a throwaway `data:` page. Passed on Linux under Xvfb only.
- `spike/test-body-electron`: a world sim in an Electron `utilityProcess`, a renderer that draws a body at the streamed pose, and a latency benchmark with two transports (a `MessageChannelMain` port, or a relay through the main process). Measured on Linux with software GL; the two transports differ by about 0.6 ms, so the choice is not a latency decision. It uses `contextIsolation: true`, but `sandbox` is turned off in its window settings.
- `spike/test-steam`: Electron 45.7.0 with `steamworks.js` 0.4.0 against Valve's test app 480. It checks the overlay, achievements, a 10 minute soak and microphone capture. I have not seen a result from a real Steam client, a GPU or Windows. Its own README says it was only verified to boot, render under software GL, fail cleanly without Steam, and run the mic and soak paths with a fake audio device.

There is no app shell: no packaged window that signs in, loads the console, joins a shard or talks to Steam.

## Scope

The shell is a thin native wrapper. It owns the window, the sign-in handoff, the bridge between the page and native features, updates, and packaging. It does not own game logic. The lobby and the HUD stay in `apps/console`; the world still runs on a shard host (`docs/SHARD-HOST-DESIGN.md`), and the economy stays in the gateway.

Out of scope here: the shard host itself, voice steering, the lobby screen contents, and any change to the API, CLI or MCP door.

## Process model

- **Main process:** creates one `BrowserWindow`, owns the Steam handle, the updater and the preload bridge handlers, and nothing else. No gameplay code.
- **Renderer:** loads the console build. Settings: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, a strict Content Security Policy, and navigation locked to the Aiverse origins (a `will-navigate` and `setWindowOpenHandler` allow list). The spike's `sandbox: false` must not carry over.
- **Preload bridge:** a small `contextBridge` surface exposed as `window.aiverseDesktop`. Its presence is the signal the console uses to show the lobby (see `docs/LOBBY-SPEC.md`). It exposes only: `platform`, `appVersion`, `steam` (see below), `openExternal(url)` limited to https links on an allow list, `getMicPermission()`, and `onUpdateReady`. No generic IPC passthrough and no filesystem or process access.
- **Optional `utilityProcess`:** the spike ran the sim locally. The target design streams from a remote shard, so the shell starts no local sim. If an offline or local mode is ever wanted, it is a separate decision.

## What the page loads

Two options; this spec picks the first.

1. **Hosted console** (default): the window loads the deployed console URL. Updates to the lobby ship without a new installer. Needs a network at launch, and the allow list above must name that origin exactly.
2. **Bundled console build:** the installer carries a copy of the console and loads it from disk. Works offline for the lobby shell, but every lobby change needs a new release, and the page must call the gateway across origins (CORS and cookie rules differ).

Risk of the first option: the page's code is whatever the server serves, so the preload bridge must stay minimal and must validate every argument, because a compromised origin could call it.

## Lobby lives in the console: browser-bundle cost and the preload gate

The lobby code stays in `apps/console` and the shell loads it (the choice in `docs/LOBBY-SPEC.md`). Cost: browsers download the lobby code too, because it is part of the same build. Mitigation: load the lobby through a lazy import, as `App.tsx` already does for other views, so a browser never fetches it unless the view is chosen. The gate is the preload flag: the console shows the lobby view only when `window.aiverseDesktop` exists. The flag is a convenience, not a security control, because any page can define that property; nothing in the lobby may unlock a server-side privilege, and every action still goes through the gateway's owner authentication.

## Sign-in

The console authenticates the owner with a bearer token. `apps/gateway/src/middleware/ownerAuth.ts` reads `Authorization: Bearer <token>` and verifies it with `verifyOwnerSession`; `apps/console/src/lib/api.ts` keeps the token in `localStorage` under `aiverse_owner_token`. The token is pinned to the account's `session_version`, so changing a password or revoking sessions invalidates it.

Plan for the shell:

1. Reuse the existing email and password sign-in screen (`features/auth/AuthScreen.tsx`) inside the window. No new auth endpoint for version one.
2. Keep the token where the console already keeps it, in the window's `localStorage`, scoped to the app's own session partition. Do not write it to a plain file.
3. Decide separately whether to move the token into the OS keychain through Electron's `safeStorage`. That needs a preload method to hand the token to the page, which enlarges the bridge. Default: no, until a threat reason is named.
4. Sign out clears the token and the session partition.
5. Email verification and password reset pages already exist as console routes. They open in the system browser, not in the game window, and return the player by a deep link (see "Deep links").

The shell never sees the password. It must never log the token.

## Entering the Verse

The lobby calls `POST /shards/join` with the active body (`docs/LOBBY-SPEC.md`). Today that route is mounted only under `AIVERSE_SHARDS_MODE=1` and nothing registers shard hosts, so every join answers `all_full`. The shard host design adds a WebSocket that redeems a single-use ticket. The shell's part is small: it hands the page nothing extra; the page opens the shard WebSocket itself with the ticket. The shell only has to keep the window alive and not suspend timers while the page is in the foreground.

Until the shard host exists, the shell can only show the lobby and the existing single-world spectator view. State this plainly in release notes; do not ship a button that cannot work.

## Steam

Source of facts: `spike/test-steam`.

- Library: `steamworks.js`, in the main process only. The renderer reaches it through `window.aiverseDesktop.steam`, which exposes read-only identity (Steam id string and display name) and `activateOverlay(page)`. Achievements and rich presence are added when a feature needs them.
- Linking Steam to the account: not designed. Open question 3 below. Until it is decided the account stays email-based and Steam is only a launcher and overlay.
- The app must start and be fully usable with no Steam client running. The spike confirmed it fails cleanly without Steam; keep that behavior and show a one-line notice.
- Overlay behavior, achievements, and the soak numbers are unverified on real hardware. A real Windows run from the Steam library is the first gate before any release work.
- Steam policy for AI-driven bodies and disclosure is unchecked (`docs/ONTOLOGY.md`, open question 6). It may add required text to the store page and the lobby.

## Microphone

Voice steering needs the mic, and so does the spike check on permission prompts (it passes only with 2 or fewer permission requests).

- Grant the microphone permission only to the app origin, through `session.setPermissionRequestHandler`; deny every other permission request and every other origin.
- macOS needs the usage string in the app's `Info.plist` and the audio-input entitlement; without them the prompt never appears. Windows needs no manifest entry for desktop apps but the privacy setting can still block capture, so the lobby needs a clear "microphone blocked" state.
- Audio never leaves the machine except through whatever voice pipeline is specified elsewhere. This spec does not define that pipeline.

## Deep links and single instance

- One running instance: `app.requestSingleInstanceLock()`; a second launch focuses the existing window and passes the link to it.
- Custom protocol `aiverse://` for returning from the system browser (email verification, password reset). Allowed paths are a fixed list; anything else is ignored. The link carries no token the page does not already require.

## Updates and packaging

- Packager and updater: not chosen. The spikes use `electron-packager` style output. Choose one tool for installers and signed updates before release.
- Targets: Windows x64 first (Steam's main audience and the spike's "must pass" platform), then macOS and Linux or Steam Deck as the spike results allow.
- Code signing: Windows and macOS signing, and macOS notarization, are required for a normal install experience. They need certificates the owner must obtain. Nothing is purchased or created by this spec.
- Steam builds are delivered through Steam's own depot upload; the in-app updater is disabled in the Steam build so the two do not fight.
- Pin the Electron version (the spikes use 45.7.0) and record the Chromium and Node versions in release notes. Electron security updates mean a regular rebuild.

## Crash and error reporting

Not designed. If added, it must strip the owner token, email and any audio, and must be opt-in.

## Security checklist

- `contextIsolation` on, `nodeIntegration` off, `sandbox` on, no `remote` module.
- Navigation and new-window allow list; external links open in the system browser.
- Bridge exposes a fixed, typed surface; every argument validated in the main process.
- Permission handler denies everything except the microphone on the app origin.
- No secrets in the installer. The gateway URL is public; keys and tokens are not shipped.
- The page is remote code in option 1: treat the bridge as an API exposed to the internet.

## Build order

Status 2026-12-16: steps 1 and 2 are merged (PR 488, `apps/desktop`). `signOut()` is the third bridge key. Step 3 onward is open.

1. Minimal shell: one hardened window loading the console, the bridge with only `platform` and `appVersion`, and the single-instance lock. Vitest or Playwright smoke test that the lobby shows only when the bridge exists.
2. Sign-in inside the window; sign-out clears the partition.
3. Microphone permission handling and the blocked state.
4. Steam init in the main process and the read-only `steam` bridge. Real Windows run through the Steam library.
5. Deep links, then updates and installers, then signing.
6. Join and play, once a shard host exists.

## Decisions adopted by default

The owner asked the agent to stop asking and choose. On 2026-12-16 every default below was adopted, so the questions are closed unless the owner reopens them. Defaults 1, 2, 3, 4 and 6 are the least-effort, reversible choices. Question 5 has no default: it needs a decision about signing certificates and money, so it stays open and blocks only build step 5.

## Questions and their defaults

1. Hosted console or bundled build? (Default: hosted.)
2. Token in `localStorage` as today, or in the OS keychain? (Default: `localStorage`.)
3. Does a Steam account link to an Aiverse account, replace email sign-in, or do neither in version one? (Default: neither; Steam is launcher and overlay only.)
4. Windows first, or Windows and macOS together? (Default: Windows first.)
5. Which installer and updater tool, and who obtains the signing certificates?
6. Is a local or offline mode wanted, which would bring back the `utilityProcess` sim from the spike? (Default: no.)

## Not measured

This spec comes from reading the three spike READMEs, `main.js` and `preload.js` of `test-body-electron`, the owner auth middleware and the console token storage. I ran no Electron build, saw no Steam, GPU or Windows result, and did not read `spike/test-steam`'s code.
