# Spike: command -> body reaction latency inside Electron, with real rendering

`host.ts` runs the world sim in an Electron **utilityProcess** (real-time loop, one frame per tick). `renderer/app.js` draws a capsule at the streamed pose
(small WebGL scene) and times each reaction twice: when the frame **arrives** in the renderer, and when the first frame containing it has been **drawn**
(next requestAnimationFrame, after render + a 1-pixel `readPixels` so the GPU has finished). Commands are sent at a random phase inside the tick cycle.
`--transport=port` = MessagePort straight renderer <-> host; `--transport=relay` = everything through the main process.

    npm install && npm run build
    ../test-steam/node_modules/.bin/electron . --tick=50 --transport=port --reps=30     # needs ../test-steam installed (Electron 45.7)
    # no GPU (container): add --no-sandbox --disable-gpu --use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader, under xvfb-run

Needs the repo checkout (it loads `packages/world-sim` and `apps/console/public/assets`).

## Result 2026-12-16 (Linux container, 4 cores, software GL at 60 Hz rAF, render cost ~7 ms; medians, ms; "arr" = arrives at the renderer)
| case | port@50ms tick | port@16ms | relay@50ms | relay@16ms |
|---|---|---|---|---|
| go_to: first speed in frame | 45 (arr 33) | 64 (arr 48) | 44 | 63 |
| go_to: body moved 2 cm | 151 (arr 139) | 146 | 147 | 148 |
| run_to: body moved 2 cm | 97 | 98 | 98 | 96 |
| face: turned 50 mrad | 44 | 46 | 48 | 47 |
| gesture clip drawn | 42 | 29 | 42 | 32 |
| stop: speed ~0 drawn | 47 | 31 | 44 | 30 |

- Arrival -> drawn adds 12-16 ms (wait for the next frame + render). Port vs relay differs by ~0.6 ms of IPC round trip: not a decision factor.
- Tick rate matters only for instant reactions (gesture/stop ~15 ms faster at 16 ms ticks). Walking onset is the sim's own turn+accelerate time (~140 ms to move 2 cm).
- Not measured: real GPU/display scanout and monitor latency (add roughly one refresh + panel latency), the real R3F console renderer, animation blending, a busy city.
