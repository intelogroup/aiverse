import { test, expect } from "bun:test";
import { JUNCTIONS, signalState, axisChangesIn, flashOn, junctionAt } from "./trafficSignals";
const j = JUNCTIONS[0];
// controls
test("control: t=0 ns green, ew red, changesIn finite", () => { const s = signalState(j, 0); expect(s.ns).toBe("green"); expect(s.ew).toBe("red"); expect(Number.isFinite(s.changesIn)).toBe(true); });
test("control: mid-cycle ew phase valid", () => { const s = signalState(j, 40); expect(["green","yellow","red"]).toContain(s.ew); expect(Number.isFinite(s.changesIn)).toBe(true); });
test("control: axisChangesIn finite in range", () => { const v = axisChangesIn(j, 10, "ns"); expect(Number.isFinite(v)).toBe(true); expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThanOrEqual(60); });
test("control: junctionAt center finds junction, far point null", () => { const c=j.rect; expect(junctionAt((c[0]+c[2])/2,(c[1]+c[3])/2)?.id).toBe(j.id); expect(junctionAt(9999,9999)).toBeNull(); });
test("control: flashOn boolean at normal times", () => { expect(typeof flashOn(1.2)).toBe("boolean"); });
// hostile: invariant = for ANY numeric now, lamps are valid, never both axes non-red, changesIn finite in (0,60], axisChangesIn finite in [0,60]
for (const now of [NaN, Infinity, -Infinity]) {
  test(`hostile: signalState(${now}) total`, () => { const s = signalState(j, now); expect(["green","yellow","red"]).toContain(s.ns); expect(["green","yellow","red"]).toContain(s.ew); expect(s.ns === "red" || s.ew === "red").toBe(true); expect(Number.isFinite(s.changesIn)).toBe(true); expect(s.changesIn).toBeGreaterThan(0); expect(s.changesIn).toBeLessThanOrEqual(60); });
  test(`hostile: axisChangesIn(${now}) finite`, () => { const v = axisChangesIn(j, now, "ew"); expect(Number.isFinite(v)).toBe(true); expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThanOrEqual(60); });
}
test("hostile: junctionAt(NaN,NaN) null not crash", () => { expect(junctionAt(NaN, NaN)).toBeNull(); });
test("hostile: junctionAt(Infinity) null", () => { expect(junctionAt(Infinity, 0)).toBeNull(); });
