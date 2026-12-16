# Steam spike app: pivot.md tests 1-8 on your PC

One Electron app (Electron 45.7.0, `steamworks.js` 0.4.0) that runs against Valve's **Spacewar (app 480)**, so you do **not** need a Steamworks account. Steam must be installed, running and logged in. While it runs, your Steam status shows you playing "Spacewar" (friends can see that).

**Not verified by me:** anything involving a real Steam client, GPU or Windows. In the container I only checked that the app boots, renders under software GL, fails cleanly without Steam, and that the mic and soak code paths work (fake audio device). `steamworks.js` 0.4.0 was last published Aug 2024 and I could not confirm it works with Electron 45 on Windows: that is exactly what tests 1-5 find out.

## Windows (the one that must pass)
1. Unzip `SteamSpike-win32-x64.zip` to a plain path (e.g. `C:\SteamSpike`). Keep `steam_appid.txt` and `steam_api64.dll` next to `SteamSpike.exe`.
2. Start Steam, log in.
3. Steam > Games > Add a Non-Steam Game to My Library > Browse > `SteamSpike.exe` > Add.
4. Make sure Steam > Settings > In Game > "Enable the Steam Overlay while in-game" is on.
5. Start it **from the Steam library**, not by double-clicking the exe (double-click also works for Steam init, but overlay tests need Steam to launch it).

## Walk through the checklist in the app's right panel
| # | Do | Pass if |
|---|----|---------|
| 1 | Launch from Steam | Steam row in the panel says `init OK`, and your Steam status shows In-Game / Spacewar |
| 2 | Shift+Tab with the scene running | Overlay draws over the still-spinning scene (also try the two API buttons) |
| 3 | Open/close the overlay 10 times fast | No flicker, freeze or crash. The panel counts frame stalls (>100/250/1000 ms) |
| 4 | Look in the overlay for Valve's report-content (flag) button | Present. Note where, or that it is missing |
| 5 | "Grant ACH_WIN_ONE_GAME" | Result `ok: true` and a Steam toast appears. "Clear it" to repeat |
| 6 | "Start 10-min soak", hands off | Auto verdict: p5 fps >= 30 and memory growth <= max(50 MB, 10 %) after warm-up. Run it on your weakest GPU (laptop iGPU) |
| 7 | "Record 5 s", speak | Auto verdict PASS: non-silent audio, <= 2 permission requests. A `mic-test.webm` is saved |
| 8 | Repeat on Steam Deck / macOS if you have them | Platform info is captured automatically |
| 9 (extra) | Paste your own OpenAI and/or ElevenLabs key, "Run latency test" | Reports LLM first token / first sentence, ElevenLabs first audio, and speech-end to first audio on YOUR network (see below) |

Set each row to PASS / FAIL / N/A and add a note (what you saw). Then **Export results** (saves a JSON and shows its path) or **Copy JSON** and paste it back to me.

## Extra: talk-back latency on your network (row 9)
Times, from the moment you stop speaking: your ASR time (default 70 ms, measured for Phonon-2.5 English in the container; change the field if yours differs) + the OpenAI model's first sentence + ElevenLabs Flash v2.5 first audio. It also reports the variant where TTS starts at the first clause.
- Keys: paste them into the two password fields. They live in memory only, go into request headers only, and are never saved, logged or put in the exported JSON. Closing the app forgets them. Use keys you are happy to use for a few cents of traffic (about 40 short requests).
- Requests go through Electron's own network stack (`net.fetch`), so it honours your system proxy and measures what a shipped Electron game would see. ElevenLabs alone works with only that key.
- Models default to `gpt-5.4-mini,gpt-6-luna,gpt-4o-mini` (edit the field). GPT-5.x and GPT-6 models run with `reasoning_effort` `none` (falls back to `minimal`/`low`), because with reasoning on they are far slower.
- Container reference (datacenter, proxy, not your network): gpt-5.4-mini ~810-960 ms speech->audio, gpt-5.6-luna ~1,060 ms, gpt-4o-mini ~1,000-1,170 ms, gpt-6-luna ~1,700 ms (first token ~1.4 s, very variable); first-clause TTS saved 0-110 ms, within noise.

## If the overlay misbehaves (tests 2-3), try the variants
Settings in the panel are saved to a config file and apply the next time you start the app **from Steam** (a relaunch from inside the app would escape Steam):
- `overlay hook`: `default` (calls `electronEnableSteamOverlay()` incl. the one-pixel repaint trick) -> `noinval` (same without the repaint trick) -> `off` (control: no hook; overlay is expected NOT to appear).
- `legacy prefs`: `contextIsolation:false` + `nodeIntegration:true`, which the steamworks.js README says is needed. The default here keeps Steam in the main process and the renderer isolated; if the overlay only works with legacy prefs, that is a finding.
- `quality`: `low` / `med` / `high` changes scene load (4k / 20k / 60k buildings, shadow-map size, pixel ratio). The scene is synthetic, **not** the real AIVerse world, so test 6 is a proxy.

## Steam Deck / Linux
Use `SteamSpike-linux-x64.zip`. In Desktop mode: unzip, add `run.sh` as the non-Steam shortcut target (it adds `--no-sandbox`; the Chromium sandbox helper is not setuid in a zip). Then launch it from Gaming Mode to test the Deck overlay.

## macOS
`SteamSpike-darwin-arm64.zip` (Apple silicon) or `-x64.zip`. The app is unsigned: right-click > Open, or `xattr -cr SteamSpike.app`. macOS asks for microphone permission on the first test 7 run.

## Rebuild / change
```
npm install
npm start                      # dev run (Steam must be running for init)
TARGETS=win32-x64 npm run pack # cross-packages from any OS into out/*.zip
npm run start:selftest         # container check; add -- --selftest-run=mic,soak --soak=15 --use-fake-device-for-media-stream
```
Without a GPU (containers/VMs) add `--disable-gpu --use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader`.
