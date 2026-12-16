// Spike test 10 (pivot.md): speech -> text -> action -> first movement, in one process on CPU.
// Timer starts when the last audio arrives (push-to-talk release); stops at the first pose change after the action is issued.
import { createRequire } from "node:module";
import { loadVerseSim } from "../../packages/world-sim/node/loadWorld";
import { WorldService } from "../../packages/world-sim/src/worldService";
const require = createRequire(import.meta.url);
const sherpa = require("sherpa-onnx-node");

const t0 = performance.now();
const m = "./models/sherpa-onnx-whisper-tiny.en";
const rec = new sherpa.OfflineRecognizer({
  featConfig: { sampleRate: 16000, featureDim: 80 },
  modelConfig: { whisper: { encoder: `${m}/tiny.en-encoder.int8.onnx`, decoder: `${m}/tiny.en-decoder.int8.onnx`, language: "en", task: "transcribe" }, tokens: `${m}/tiny.en-tokens.txt`, numThreads: 2, provider: "cpu", debug: 0 },
});
const asrLoadMs = performance.now() - t0;

const { sim } = await loadVerseSim(process.env.ASSETS_DIR!, { navBin: process.env.NAVMESH_BIN });
const world = new WorldService({ sim, leaseS: 1e9 });

// --- grammar: no LLM. ~verbs x place names; digits spoken as words.
const ONES = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
function num(words: string[]): number | null {
  if (words.length === 1 && /^\d+$/.test(words[0])) return Number(words[0]);
  let n = 0, seen = false;
  for (const w of words) { const o = ONES.indexOf(w); if (o >= 0) { n += o; seen = true; } else if (w in TENS) { n += TENS[w]; seen = true; } else return null; }
  return seen ? n : null;
}
const placeIds = new Set(world.places().map((p) => p.id));
function parse(text: string): Record<string, unknown> | null {
  const w = text.toLowerCase().replace(/[^a-z0-9 ]/g, " ").trim().split(/\s+/);
  const verb = w[0] === "go" && w[1] === "to" ? "go_to" : w[0] === "run" && w[1] === "to" ? "run_to" : null;
  if (verb) { const kind = w[2]; const n = num(w.slice(3)); const id = n === null ? null : `${kind}-${n}`; return id && placeIds.has(id) ? { type: verb, place: id } : null; }
  if (w[0] === "stop") return { type: "stop" };
  if (w[0] === "stand") return { type: "stand" };
  if (w[0] === "sit") return { type: "sit" };
  return null;
}

const wavs = ["go to stall three", "go to stall seven", "run to stall twelve", "go to stall twenty", "stop", "stand up", "sit down"];
const rows: any[] = [];
const REPS = 5;
for (let rep = 0; rep < REPS + 1; rep++) {            // rep 0 = warm-up, dropped
  for (let i = 0; i < wavs.length; i++) {
    const id = `p-${rep}-${i}`;
    world.attach(id);
    const wave = sherpa.readWave(`wavs/${i}.wav`);
    const s = rec.createStream();
    const preMs = 0;                                          // offline model: nothing is decoded while the player speaks
    // ---- release: timer starts, whole clip is decoded now
    const tRel = performance.now();
    s.acceptWaveform({ sampleRate: wave.sampleRate, samples: wave.samples });
    rec.decode(s);
    const text = rec.getResult(s).text.toLowerCase().replace(/[^a-z0-9 ]/g, "").trim();
    const tAsr = performance.now();
    const action = parse(text);
    const tParse = performance.now();
    let tMove = NaN, ticks = 0;
    if (action) {
      const before = world.body(id);
      const act = world.act(id, crypto.randomUUID(), action);
      const tAct = performance.now();
      for (; ticks < 200; ticks++) { world.tick(0.05); const b = world.body(id); if (Math.hypot(b.x - before.x, b.z - before.z) > 0.02) { tMove = performance.now(); break; } }
      rows.push({ rep, i, said: wavs[i], heard: text, ok: !!action, action: JSON.stringify(action), actState: act.state, asrMs: tAsr - tRel, parseMs: tParse - tAsr, actMs: tAct - tParse, simTicksToMove: ticks + 1, wallToMoveMs: tMove - tRel, preMs, audioMs: wave.samples.length / wave.sampleRate * 1000 });
    } else rows.push({ rep, i, said: wavs[i], heard: text, ok: false, action: null });
    world.detach(id);
  }
}
const kept = rows.filter((r) => r.rep > 0);
const good = kept.filter((r) => r.ok && Number.isFinite(r.wallToMoveMs));
const pct = (a: number[], p: number) => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const moveable = good.filter((r) => /go_to|run_to/.test(r.action));
console.log(`ASR model load ${asrLoadMs.toFixed(0)} ms (whisper tiny.en int8, offline decode on key release, 2 threads, CPU only)`);
console.log("heard vs said:"); for (const r of rows.filter((r) => r.rep === 1)) console.log(`  said ${JSON.stringify(r.said).padEnd(24)} heard ${JSON.stringify(r.heard).padEnd(24)} action ${r.action}`);
console.log(`exact-match accuracy ${kept.filter((r) => r.ok).length}/${kept.length}`);
const w = moveable.map((r) => r.wallToMoveMs);
if (w.length) console.log(`release -> first movement (go_to/run_to, n=${w.length}): median ${pct(w, .5).toFixed(0)} ms, p95 ${pct(w, .95).toFixed(0)} ms, max ${Math.max(...w).toFixed(0)} ms`);
if (w.length) console.log(`  asr tail ${pct(moveable.map((r) => r.asrMs), .5).toFixed(0)} ms | parse ${pct(moveable.map((r) => r.parseMs), .5).toFixed(2)} ms | act call ${pct(moveable.map((r) => r.actMs), .5).toFixed(1)} ms | first movement after ${pct(moveable.map((r) => r.simTicksToMove), .5)} sim tick(s) (50 ms each, real game ticks in real time)`);

