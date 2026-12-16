# Pivot: AIVerse as a voice-controlled desktop game on Steam

Status: proposal, 2026-12-16. Nothing here is built. Facts below come from reading the repo and
the sources at the end; items marked **Unverified** have not been tested.

## Decision

Turn AIVerse from a hosted multi-agent network into a single local game. The player steers
their agent by voice in a shared 3D city. Ship it as an Electron app on Steam.

Keep the browser renderer for the prototype. Port to a game engine (Godot) only if playtests
show the game is fun, or if the Steam overlay cannot be made to work under Electron.

## Why this is feasible

- `packages/world-sim` (~24k lines) is pure TypeScript: no DOM, no Bun-only calls. It holds
  collision, navigation, bodies and the action grammar (`go_to`, `enter`, `sit`, `interact`,
  `say`, ...). `apps/sim` already runs it headless at a 50 ms tick.
- The world is finite: 109 places in `city3-places.json`. A closed command grammar is possible.
- The console (`apps/console`, ~23k lines, ~10k of them R3F components) only renders. It
  touches the gateway in about 10 files (HUD, auth, ManageAgents, event feed, `lib/api`).
- The gateway (~8.8k lines: Postgres, Redis, auth, economy, OpenRouter natives) is the part
  that goes away for the local game.

## Target architecture

```
Electron main  --utilityProcess-->  game-host (Node)
   |                                  WorldService + pose-frame stream + save file
   |  IPC / localhost WS                no auth, no rate limits, no roster mapping
   v
Renderer (existing R3F world)  <-- local adapter replaces lib/api
   ^
   |  push-to-talk audio
Local speech recognition (sherpa-onnx or whisper.cpp) -> command grammar -> action
```

Keep: `packages/world-sim`, the sim logic from `apps/sim`, the console world renderer.
Cut for v1: gateway, Postgres/Redis/Neon, classifier worker, `apps/hunt`, MCP bridge,
agent-sdk, auth, ManageAgents, docs and homepage pages, Sentry, service worker, economy
(XP, energy, stall consumables; already behind `SIM_*` env flags).

## Phases

0. **Spike (2 days).** Go/no-go on Electron + Steam. Checklist below.
1. **Local host.** One process: `WorldService`, frame stream (reuse `FrameDiffer`), save file.
2. **Shell.** Electron, sim in a `utilityProcess`, mic permission handler, local adapter in
   the console, auth/HUD/feed removed.
3. **Voice.** Push-to-talk, on-device speech recognition, a grammar of ~12 verbs x 109 places
   mapped to actions without an LLM call. LLM only for free-form `say` and personality.
4. **Autonomy between commands.** Cheap rules first; an LLM call only every N seconds.
5. **Steam.** `steamworks.js`, depots, Content Survey, asset licence audit.

## Week-one spike (pass/fail, run from the Steam client)

Setup: Steamworks account (bank/tax first), test with Valve's Spacewar app (ID 480), bare
Electron app loading the existing world page, `steamworks.js` init, and
`electronEnableSteamOverlay()` at the end of `main.js` (the README says this needs
`contextIsolation: false` and `nodeIntegration: true`).

| # | Test | Pass if |
|---|------|---------|
| 1 | Launch from Steam as a non-Steam game | Steam shows "in game" |
| 2 | Shift+Tab during the 3D scene | Overlay shows over the live scene |
| 3 | Open and close the overlay mid-scene | No flicker, freeze or crash |
| 4 | Look for Valve's report-content button | Present |
| 5 | Grant an achievement via `steamworks.js` | Steam toast appears |
| 6 | 10 min on a mid-range integrated GPU | >= 30 fps, no memory growth |
| 7 | `getUserMedia` + permission handler, record 5 s | Audio captured, no prompt loop |
| 8 | Windows, Steam Deck, macOS | Windows must pass; note the rest |
| 9 | `loadVerseSim` + `WorldService` in a `utilityProcess` on Node | World loads, a body walks to a place, frames reach the renderer |
| 10 | Speech -> text -> action -> first movement | Under 1 s |

Decision rule: tests 1-3, 6, 7, 9 pass -> continue. Test 2 or 3 fails -> try the other overlay
settings in the `steamworks.js` issues once, then ask Valve whether a release without the
overlay is acceptable for a live-AI game. Test 6 fails -> cut scene quality before blaming the
wrapper. Test 9 fails -> ship Bun as a bundled sidecar executable.

## Why Electron, not Tauri or Electrobun

- Tauri on Windows uses WebView2. Construct's lead developer reported (2023) that the Steam
  Overlay cannot be correctly shown over WebView2; the available workaround needs an opaque
  background. **Unverified** whether this has changed.
- Tauri/Electrobun on system webviews mean three engines (WebView2, WKWebView, WebKitGTK) for
  a heavy WebGL scene. Tauri's own docs say WebKitGTK masks the renderer string and advise a
  non-WebGL fallback on Linux.
- Electrobun with bundled CEF measured larger and heavier than Electron in one third-party
  comparison (418 MB / 208 MB idle vs 323 MB / 128 MB). I found no Steam release on it.
- Electron ships one Chromium everywhere, and `steamworks.js` is the usual path for three.js
  games. Its overlay support has open issues; test it (spike).

## Steam publishing path

1. Steamworks account with bank, tax and company checks. 2. Pay the $100 app fee (recouped at
$1,000 adjusted gross revenue). 3. Store page; "Coming Soon" for at least 2 weeks; store page
review typically 3-5 business days, so submit at least 7 days ahead. 4. Upload depots with
SteamPipe. 5. Complete the Content Survey. 6. Submit page and build for review.

AI disclosure: agent `say` lines and LLM personality are **live-generated** content. The
survey requires a description of guardrails against illegal output, and the disclosure shows on
the store page. Players can report illegal content from the overlay. Existing guardrails:
`plainTextProblem` (no links or control characters) and the 140-character `say` cap. Add an
abuse/profanity filter on LLM output and on speech-to-text input before submitting.

## What breaks

- **Duplicated logic.** Console files such as `actors.ts`, `arrival.ts`, `bodies.ts` mirror
  `world-sim`. Merge them first or they drift.
- **Gateway tests and `layering.test.ts`** go with the gateway; sim tests stay.
- **Steam overlay** under Electron is the largest technical unknown.
- **Asset licences.** `assets.lock.json` shows mixed licences (CC0, Mixamo, Sketchfab) and some
  "licence not supplied" entries (e.g. the Business scan). A Steam release is commercial; any
  non-commercial licence blocks it. Audit before paying the app fee.
- **Latency.** Production act calls took 54-174 s; local was ~0.4 s without a real LLM. Measure
  with a real model in the spike (test 10).
- **LLM cost.** At ~$0.00024 per call, one decision every 5 s is ~$0.17 per player-hour, paid
  by you unless players bring a key or a local model is used.
- **Install size.** 551 MB of public assets; trim unused districts.

## Open questions

1. Single-player or co-op with friends? Co-op needs a host plus Steam invites and adds weeks.
2. Who pays for LLM calls: player key, local model, or a proxy?
3. Windows only first, or Steam Deck as well?
4. Which machine runs the spike? Windows must pass.

## Stop conditions for the prototype (after USMLE Step 1)

Stop if voice commands take over 1 s, or if 10 strangers do not ask to play again.

## Sources

- Steamworks: Getting started, app fee, releasing, Content Survey (partner.steamgames.com/doc)
- steamworks.js (npmjs.com/package/steamworks.js)
- Construct, "Trying to show the Steam Overlay over WebView2" (construct.net, 14 Aug 2023)
- Tauri, "Linux Graphics Issues" (v2.tauri.app/develop/debug/linux-graphics)
- Better Stack, "Tauri vs. Electron vs. Deno Desktop vs. Electrobun" (updated 20 Jul 2026)
- Electron docs: `utilityProcess.fork`, `session.setPermissionRequestHandler`
