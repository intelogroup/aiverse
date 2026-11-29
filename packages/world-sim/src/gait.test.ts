import { describe, expect, test } from "bun:test";
import { approach, cycleRateFor, gaitTargets, runTimeForWalkPhase, smoothstep, MIN_WALK_RATE } from "./gait";

const spec = { walkSpeed: 1.5, runSpeed: 5, walkDuration: 0.9, runDuration: 0.65 };
const FLOOR = MIN_WALK_RATE / spec.walkDuration;
const CAP = 1.5 / spec.runDuration;
const finite = (n: number) => Number.isFinite(n);
const weightsOk = (t: ReturnType<typeof gaitTargets>) =>
  finite(t.idle) && finite(t.walk) && finite(t.run) && finite(t.cycleRate) &&
  t.idle >= 0 && t.idle <= 1 && t.walk >= 0 && t.walk <= 1 && t.run >= 0 && t.run <= 1 &&
  Math.abs(t.idle + t.walk + t.run - 1) < 1e-9 && t.cycleRate >= FLOOR - 1e-12 && t.cycleRate <= CAP + 1e-12;

describe("controls", () => {
  test("smoothstep midpoint", () => { expect(smoothstep(0, 1, 0.5)).toBe(0.5); });
  test("gaitTargets standing", () => { const t = gaitTargets(0, spec); expect(t.idle).toBe(1); expect(weightsOk(t)).toBe(true); });
  test("gaitTargets walking", () => { expect(weightsOk(gaitTargets(1.5, spec))).toBe(true); });
  test("approach partial", () => { expect(approach(0, 1, 0.1, 0.5)).toBeCloseTo(0.2); });
  test("runTimeForWalkPhase quarter", () => { expect(runTimeForWalkPhase(0.25, 0, 2)).toBeCloseTo(0.5); });
});

describe("hostile numeric shapes", () => {
  test("smoothstep NaN x is finite in [0,1]", () => { const v = smoothstep(0, 1, NaN); expect(finite(v) && v >= 0 && v <= 1).toBe(true); });
  test("smoothstep degenerate band lo==hi is finite in [0,1]", () => { const v = smoothstep(0.5, 0.5, 0.5); expect(finite(v) && v >= 0 && v <= 1).toBe(true); });
  test("gaitTargets NaN speed", () => { expect(weightsOk(gaitTargets(NaN, spec))).toBe(true); });
  test("gaitTargets Infinity speed", () => { expect(weightsOk(gaitTargets(Infinity, spec))).toBe(true); });
  test("gaitTargets -Infinity speed", () => { expect(weightsOk(gaitTargets(-Infinity, spec))).toBe(true); });
  test("cycleRateFor NaN speed finite in [floor,cap]", () => { const v = cycleRateFor(NaN, 0, spec); expect(finite(v) && v >= FLOOR - 1e-12 && v <= CAP + 1e-12).toBe(true); });
  test("cycleRateFor NaN runMix finite in [floor,cap]", () => { const v = cycleRateFor(2, NaN, spec); expect(finite(v) && v >= FLOOR - 1e-12 && v <= CAP + 1e-12).toBe(true); });
  test("cycleRateFor Infinity speed finite in [floor,cap]", () => { const v = cycleRateFor(Infinity, 0.5, spec); expect(finite(v) && v >= FLOOR - 1e-12 && v <= CAP + 1e-12).toBe(true); });
  test("approach NaN cur finite", () => { expect(finite(approach(NaN, 1, 0.1, 0.5))).toBe(true); });
  test("approach NaN dt finite", () => { expect(finite(approach(0, 1, NaN, 0.5))).toBe(true); });
  test("approach NaN fadeS finite", () => { expect(finite(approach(0, 1, 0.1, NaN))).toBe(true); });
  test("runTimeForWalkPhase NaN phase finite in [0,dur)", () => { const v = runTimeForWalkPhase(NaN, 0, 2); expect(finite(v) && v >= 0 && v < 2).toBe(true); });
  test("runTimeForWalkPhase NaN offset finite in [0,dur)", () => { const v = runTimeForWalkPhase(0.5, NaN, 2); expect(finite(v) && v >= 0 && v < 2).toBe(true); });
  test("runTimeForWalkPhase NaN duration finite", () => { expect(finite(runTimeForWalkPhase(0.5, 0, NaN))).toBe(true); });
});
