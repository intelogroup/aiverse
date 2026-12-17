# Spike: Electron main process driving the native Phonon `ptts` binary (no Python)

2026-12-16, Linux container, Electron 45.7.0 (Node 24.23, Chromium 156) under Xvfb with `--no-sandbox --disable-gpu`.

Build the binary: `cargo install ptts --locked --features cli` (the default features install no binary). ~2 min on 4 cores, no Python.
Run: `PTTS_BIN=/path/to/ptts OUT_WAV=out.wav xvfb-run -a node_modules/.bin/electron --no-sandbox --disable-gpu main.js`

Result: PASS for "an Electron app can ship and spawn the native Phonon binary".
- A Chromium window opens, the main process spawns `ptts`, a valid WAV is written (same 130,604 bytes as the Python runtime for the same text).
- One-shot spawn: cold 4.9 s (includes first model download/load), warm ~1.7 s each. **A one-shot spawn reloads the model every time, so this is not the live-talk path.**
  The 35-40 ms first-chunk figure (README in ../test-tts) needs a persistent engine: keep the model loaded (the `ptts` library via FFI/native addon, or its WebSocket server) and stream.
- First run downloads the model from Hugging Face. A shipped game must bundle the model and pass `--model <local dir>`.
- Not tested: persistent/streaming integration, audio playback, Windows/macOS builds, the Steam overlay, GPU.
