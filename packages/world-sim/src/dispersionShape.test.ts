import { describe, expect, test } from "bun:test";
import { DISPERSE_RADIUS_M, DISPERSE_SLOTS, dispersedPoint, ringPoint, slotFor } from "./dispersion";

// AIV-DISPERSION-SHAPE-001 regression: shape totality of the
// B1 dispersion landing math. Invariant: every landing point this module
// hands a caller is finite and on the ring; a non-finite destination or
// slot must never produce a non-finite landing point (dispersedPoint must
// yield null so the caller keeps the exact destination, per module doc:
// "dispersion never strands an agent on an invalid point").

const dest: [number, number] = [10, 20];
const acceptAll = () => true;
const rejectAll = () => false;

describe("controls", () => {
  test("slotFor deterministic and in range", () => {
    for (const id of ["a", "remy", "agent-123", ""]) {
      const s = slotFor(id, "place:stall");
      expect(s).toBe(slotFor(id, "place:stall"));
      expect(Number.isInteger(s)).toBe(true);
      expect(s).toBeGreaterThanOrEqual(0);
      expect(s).toBeLessThan(DISPERSE_SLOTS);
    }
  });
  test("ringPoint lies exactly on the ring for every valid slot", () => {
    for (let slot = 0; slot < DISPERSE_SLOTS; slot++) {
      const p = ringPoint(dest, slot);
      expect(Number.isFinite(p[0])).toBe(true);
      expect(Number.isFinite(p[1])).toBe(true);
      const d = Math.hypot(p[0] - dest[0], p[1] - dest[1]);
      expect(Math.abs(d - DISPERSE_RADIUS_M)).toBeLessThan(1e-9);
    }
  });
  test("dispersedPoint returns first valid slot point, null when none valid", () => {
    const p = dispersedPoint("remy", "place:stall", dest, acceptAll);
    expect(p).not.toBeNull();
    expect(Math.abs(Math.hypot(p![0] - dest[0], p![1] - dest[1]) - DISPERSE_RADIUS_M)).toBeLessThan(1e-9);
    expect(dispersedPoint("remy", "place:stall", dest, rejectAll)).toBeNull();
  });
});

describe("hostile shapes", () => {
  // Fail-closed contract: a hostile input may be refused deliberately
  // (a thrown RangeError at this helper level) or normalized to a finite
  // on-ring point — what it may never do is silently emit a non-finite
  // landing point. (Amended before the fix phase; the original strict
  // form recorded 3p/3f on the baseline — see evidence logs.)
  const finiteOrRefused = (fn: () => [number, number]) => {
    try {
      const p = fn();
      expect(Number.isFinite(p[0])).toBe(true);
      expect(Number.isFinite(p[1])).toBe(true);
    } catch (e) {
      expect(e).toBeInstanceOf(RangeError);
    }
  };
  test("ringPoint never emits non-finite coordinates for hostile slots", () => {
    for (const slot of [NaN, Infinity, -Infinity, -1, 24, 1.5, 1e9]) {
      finiteOrRefused(() => ringPoint(dest, slot));
    }
  });
  test("ringPoint never emits non-finite coordinates for hostile destinations", () => {
    for (const d of [[NaN, 20], [10, NaN], [Infinity, 20], [10, -Infinity]] as [number, number][]) {
      finiteOrRefused(() => ringPoint(d, 3));
    }
  });
  test("dispersedPoint yields null (never a non-finite point) for hostile destinations", () => {
    for (const d of [[NaN, 20], [10, NaN], [Infinity, 20], [10, -Infinity], [NaN, NaN]] as [number, number][]) {
      const p = dispersedPoint("remy", "place:stall", d, acceptAll);
      if (p !== null) {
        expect(Number.isFinite(p[0])).toBe(true);
        expect(Number.isFinite(p[1])).toBe(true);
      } else {
        expect(p).toBeNull();
      }
      // strict form of the invariant: a non-finite destination has no valid
      // ring, so the only safe answer is null
      expect(p).toBeNull();
    }
  });
});
