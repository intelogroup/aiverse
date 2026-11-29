import { beforeEach, describe, expect, test } from "bun:test";
import { _forTests, noteObservation, takeTally } from "./visitTally";

const at = (x: number, z: number, more: Record<string, unknown> = {}) => ({ body: { x, z }, nearestPlace: null, insideRoom: null, heard: [], vehicle: null, ...more });

beforeEach(() => _forTests.clear());

describe("visit tally hostile observe shapes", () => {
  test("control: valid observation counts distance and heard lines", () => {
    noteObservation("v", at(0, 0, { heard: [{ seq: 1, from: "b-a" }] }));
    noteObservation("v", at(3, 4, { heard: [{ seq: 2, from: "b-a" }] }));
    const t = takeTally("v")!;
    expect(t.distanceM).toBeCloseTo(5, 5);
    expect(t.heardLines).toBe(2);
  });

  test("control: existing garbage shapes never throw", () => {
    for (const bad of [null, undefined, 5, "x", [], { body: { x: "1", z: null } }, { heard: [null, { seq: "a" }] }]) {
      expect(() => noteObservation("v", bad as never)).not.toThrow();
    }
    expect(takeTally("v")!.heardLines).toBe(0);
  });

  test("control: heard as a string does not throw and counts nothing", () => {
    expect(() => noteObservation("v", at(0, 0, { heard: "line" as never }))).not.toThrow();
    expect(takeTally("v")!.heardLines).toBe(0);
  });

  test("control: after a hostile payload a valid observation still tallies", () => {
    try { noteObservation("v", at(0, 0, { heard: 5 as never })); } catch { /* judged by hostile legs */ }
    noteObservation("v", at(0, 0, { heard: [{ seq: 1, from: "b-a" }] }));
    noteObservation("v", at(3, 4));
    const t = takeTally("v")!;
    expect(t.heardLines).toBe(1);
    expect(t.distanceM).toBeCloseTo(5, 5);
  });

  test("hostile: heard as a number must not throw", () => {
    expect(() => noteObservation("v", at(0, 0, { heard: 5 as never }))).not.toThrow();
  });

  test("hostile: heard as a plain object must not throw", () => {
    expect(() => noteObservation("v", at(0, 0, { heard: { seq: 1, from: "b-a" } as never }))).not.toThrow();
  });

  test("hostile: heard as a boolean must not throw", () => {
    expect(() => noteObservation("v", at(0, 0, { heard: true as never }))).not.toThrow();
  });

  test("hostile: heard as a number leaves heard counts untouched", () => {
    try { noteObservation("v", at(0, 0, { heard: 5 as never })); } catch { /* throw itself judged above */ }
    expect(takeTally("v")!.heardLines).toBe(0);
  });
});
