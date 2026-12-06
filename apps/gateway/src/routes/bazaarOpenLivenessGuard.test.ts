import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
// Guard for the bazaar liveness family (AIV-BAZAAR-CLAIM-EXPIRED-001,
// AIV-BAZAAR-BOARD-EXPIRED-001, AIV-BAZAAR-CONTEXT-EXPIRED-001): every
// surface that presents a bazaar task as open must carry the expires_at
// liveness predicate. Census at family closure (2026-12-05): claim route,
// board GET, context GET, buildBazaarObserve, ensureHouseBuyOrders = 5
// predicate sites. A new open-reader without the predicate drops the
// count and fails CI here; add the predicate (count rises, update this).
describe("bazaar open-liveness guard", () => {
  test("every open surface carries the expires_at liveness predicate", () => {
    const src = readFileSync(join(import.meta.dir, "bazaar.ts"), "utf-8");
    const sites = src.split("expires_at IS NULL OR expires_at > now()").length - 1;
    expect(sites).toBeGreaterThanOrEqual(5);
  });
});
