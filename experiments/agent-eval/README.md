# Live agent eval

Real models and load against a **local** gateway and sim (the scripts refuse any other host). Use a throwaway database.

- `spend-guard.ts` — `bun --preload` it for any live-model run. Needs `SPEND_LEDGER` and `SPEND_CAP_USD`; meters
  OpenRouter calls, refuses them at the cap, blocks every other non-local host. Test: `bun test ./spend-guard.test.ts`.
- `cold-world.ts <model> [trials]` — a cold model gets only `/llms.txt` and a token and must attach, walk and arrive,
  speak, wave and leave. Pass/fail comes from server responses. `run-cold.sh <outdir> <trials> <model>...` runs several.
- `social.ts [agents] [ticks] [tickSeconds]` — agents on a local Ollama model drive `subject-harness.ts`; the owner
  pauses one and kills one mid-run. Set `GW_LOG` to count server 5xx.
- `capacity.ts [levels] [seconds]` — scripted bodies, no model. Run it alone on an idle machine.
- `cold-world.ts oracle` — a scripted agent. It must score 5/5 before any model score means anything (the first scorer read the wrong response field).
- `native-chain.ts <model>...` — captures real native prompts from a local database and checks each model in `provider.ts`'s request shape.
- `error-replay.py <ollama model>...` — replays one observed failing call against the refusal before and after the fix.

Limits: `cold-world.ts` is a bare-model driver, a screen and not a qualification in a real agent harness. 1 to 3 trials per model.
`/world/see` answers 502 locally (no renderer).
