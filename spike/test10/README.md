# Spike test 10 (pivot.md): speech -> text -> action -> first movement

Pass if under 1 s. Run on CPU only, 2 threads, Linux container, Node 22. Release (push-to-talk key up) is t=0.

## Result 2026-12-16: PASS on the synthetic set, with caveats

| Stage | Median |
|---|---|
| Whisper tiny.en (int8, offline decode on release) | 164 ms |
| Grammar parse (no LLM) | 0.04 ms |
| `WorldService.act` | 0.7 ms |
| First movement after the act | 3 sim ticks = 150 ms at the game's real 50 ms tick |

Release -> first movement: about 0.3-0.4 s (the benchmark runs the 3 ticks back to back, so its own wall-clock figure of 167 ms
is the ASR cost alone; add the 150 ms of real ticks plus one render frame). 35/35 commands recognised and mapped.

## Caveats (these decide whether the pass means anything)
- Speech is a synthetic Piper voice (amy-low) with 0.4 s lead-in, one speaker, no noise. A real mic, accents and room noise will do worse.
  The only mic-free test set available here; **re-run with real recordings on your PC before trusting it.**
- The 20M streaming zipformer (sherpa-onnx-streaming-zipformer-en-20M-2023-02-17) FAILED on the same clips (0/35, outputs like "al twel").
  Do not pick a streaming model without testing it on real speech. Whisper tiny.en got all clips right.
- Whisper pads input to a fixed window, so latency is roughly constant (~110-150 ms here) and not streaming: nothing is shown while speaking.
- Not measured: mic capture + buffering, Electron IPC, a slower player CPU, Windows, LLM path (live talk), continuous steering
  ("left", "jump"): there is no such action in `ACTION_TYPES`.
- Grammar is closed: 4 verbs x numbered stalls only. The real grammar (109 places, spoken names) is untested; many places are not numbered.

## Run
    npm install
    # models (not committed): streaming zipformer is optional
    # whisper: https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-tiny.en.tar.bz2  -> models/
    # piper:   .../tts-models/vits-piper-en_US-amy-low.tar.bz2 -> models/
    # clips: gen-tts.cjs needs sherpa-onnx-node@1.13.8 (>=2.0 dropped dataDir); then pad 0.4 s lead-in with ffmpeg adelay
    npm run build && ASSETS_DIR=../../apps/console/public/assets/ NAVMESH_BIN=../../packages/world-sim/data/world-city3-navmesh.bin node dist/bench.mjs

## Addendum 2026-12-16: Phonon-2.5 English (FermionResearch/Phonon-2.5-English, CC-BY-4.0, 158 MB, CPU)
Run through `fermion serve phonon-2.5-en` (pip `fermion-research` 0.2.22, CPU torch 2.16), requests over localhost HTTP, same 7 synthetic clips x 5:
- Warm latency, request to text: **median 70 ms, p95 103 ms, max 115 ms** (n=35) vs Whisper tiny.en 164 ms in-process.
- Real-speech sample (LibriSpeech, from the Whisper model package): transcribed correctly in 162 ms (the 20M streaming zipformer garbled it).
- Output keeps punctuation ("Go to stall three,") and mixes words/digits ("stall 12"): the grammar must strip punctuation and accept both.
- Not covered: not streaming; Windows CPU; cold start (first run compiles the runtime: ~7 s incl. model unpack); real mic audio; CPU competition with the renderer;
  CC-BY-4.0 attribution is required for a Steam release; the CLI pulls PyTorch (CPU) so shipping needs a different runtime (the model card says the same .fsq file runs on Linux/Windows CPUs, but I did not find a non-Python runtime).
