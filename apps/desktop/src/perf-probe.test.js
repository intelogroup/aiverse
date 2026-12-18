import { describe, expect, test } from "bun:test";
import probe from "./perf-probe.js";

describe("percentile / summarizeGaps", () => {
  test("empty input gives nulls, not NaN", () => {
    expect(probe.summarizeGaps([])).toEqual({ n: 0, p50: null, p95: null, p99: null, max: null, over50: 0, over100: 0 });
  });
  test("percentiles and thresholds", () => {
    const gaps = Array.from({ length: 100 }, (_, i) => (i === 99 ? 400 : 16));
    const s = probe.summarizeGaps(gaps);
    expect(s.n).toBe(100);
    expect(s.p50).toBe(16);
    expect(s.p95).toBe(16);
    expect(s.max).toBe(400);
    expect(s.over50).toBe(1);
    expect(s.over100).toBe(1);
  });
  test("does not mutate its input", () => {
    const g = [30, 10, 20]; probe.summarizeGaps(g); expect(g).toEqual([30, 10, 20]);
  });
});

describe("buildReport", () => {
  test("combines phases and environment into one JSON-safe object", () => {
    const r = probe.buildReport({
      env: { electron: "45.7.0", platform: "win32", arch: "x64", app: "0.1.0", gpu: "ANGLE" },
      readyMs: 8200,
      movement: { gaps: [16, 17, 120], longTasks: [60, 250], heapMB: [100, 140] },
      load: { gaps: [16, 900], longTasks: [3000], heapMB: [50] },
    });
    expect(r.readyMs).toBe(8200);
    expect(r.movement.frames.max).toBe(120);
    expect(r.movement.longTasks).toEqual({ n: 2, max: 250 });
    expect(r.movement.heapMB).toEqual({ first: 100, last: 140, peak: 140 });
    expect(r.load.frames.max).toBe(900);
    expect(() => JSON.stringify(r)).not.toThrow();
  });
  test("null readyMs (never became ready) is kept, not hidden", () => {
    const r = probe.buildReport({ env: {}, readyMs: null, movement: { gaps: [], longTasks: [], heapMB: [] }, load: { gaps: [], longTasks: [], heapMB: [] } });
    expect(r.readyMs).toBeNull();
    expect(r.movement.heapMB).toEqual({ first: null, last: null, peak: null });
  });
});

describe("enabled", () => {
  test("only on an explicit 1", () => {
    expect(probe.enabled({ AIVERSE_DESKTOP_PERF: "1" })).toBe(true);
    for (const v of [undefined, "", "0", "true"]) expect(probe.enabled({ AIVERSE_DESKTOP_PERF: v })).toBe(false);
  });
});

describe("pageScript", () => {
  test("is a self-contained expression with no node access", () => {
    const s = probe.PAGE_SCRIPT;
    expect(s).not.toMatch(/\brequire\b|\bprocess\b/);
    expect(() => new Function(`return (${s.replace(/;\s*$/, "")})`)).not.toThrow();
  });
});
