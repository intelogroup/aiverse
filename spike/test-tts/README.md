# Spike: TTS candidates for the agent's voice (pivot.md, phase 4 "live talk")

Measured 2026-12-16 in a Linux container (4 cores, CPU only). Sentence: "Sure, heading to stall three now."

| Engine | First audio | Full clip | Notes |
|---|---|---|---|
| Phonon 31M English via `ptts` (q8, on-device) | **~35-40 ms** to first chunk | 294-703 ms for 1.3-3.8 s audio (RTF ~0.2) | Apache-2.0. Only the `default` voice registered in this setup. |
| ElevenLabs Flash v2.5 (HTTP stream, reused connection) | **median 203 ms** (195-236) | 239 ms for 2.0 s | needs a key + network; includes sandbox proxy hop |
| ElevenLabs Turbo v2.5 | median 200 ms | 218 ms | |
| ElevenLabs Multilingual v2 | median 437 ms | 451 ms | too slow for live talk |

Findings
- **Licences:** only `phonon-31m-en` is Apache-2.0. The 40M models (en/fr/de/es/pt/multilingual) are **CC BY-NC 4.0**: non-commercial, so they cannot ship in a paid Steam game.
- `ptts` is a Rust runtime with a standalone binary, Python/Node/browser/C bindings: a better fit for Electron than the Python CLI the Phonon ASR needs. Not tested here.
- Transformers.js 4.3.2 and 4.4.0-next.1 have no Phonon support (0 matches in dist); the model card's pipeline snippet does not run yet.
- Not measured: sound quality (no listening here), other Phonon voices, Windows, CPU contention with the 3D renderer, ElevenLabs WebSocket input streaming (LLM tokens in), ElevenLabs from a home network (this is a datacenter), cost per hour of talk.
- ElevenLabs free plans have no commercial licence; published output needs attribution.

Run: `python3 phonon_bench.py` (venv with `pip install ptts`), `python3 eleven_ttfa.py` (key injected by a proxy; never put a key in files).
