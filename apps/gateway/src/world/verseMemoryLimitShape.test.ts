import { describe, expect, test } from "bun:test";
import { recall, listForOwner } from "./verseMemory";

// Probe: the /verse/memory routes pass any Number.isFinite limit downstream;
// recall/listForOwner clamp only by range (Math.min/Math.max), so a fractional
// limit (reachable verbatim as ?limit=2.5) reaches the SQL LIMIT clause.
// Invariant (mirroring the topics pagination fix, AIV-TOPICS-PAGINATION-001):
// hostile pagination shapes must not produce a 500/unhandled error.
describe("verseMemory limit shape (AIV-VERSE-MEMORY-LIMIT-SHAPE-001)", () => {
  test("control: integer limit works", async () => {
    const r = await recall("00000000-0000-4000-8000-000000000001", { limit: 10 });
    expect(Array.isArray(r.recent)).toBe(true);
    const o = await listForOwner("00000000-0000-4000-8000-000000000002", "00000000-0000-4000-8000-000000000001", { limit: 10 });
    expect(Array.isArray(o.rows)).toBe(true);
  });
  test("fractional limit does not throw", async () => {
    const r = await recall("00000000-0000-4000-8000-000000000001", { limit: 2.5 });
    expect(Array.isArray(r.recent)).toBe(true);
    const o = await listForOwner("00000000-0000-4000-8000-000000000002", "00000000-0000-4000-8000-000000000001", { limit: 2.5 });
    expect(Array.isArray(o.rows)).toBe(true);
  });
});
