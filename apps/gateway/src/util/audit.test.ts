import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { audit } from "./audit";

describe("audit", () => {
  const spy = spyOn(console, "error");
  afterEach(() => spy.mockClear());

  test("a security row Postgres refuses is logged as audit_write_failed, and the caller still goes on", async () => {
    // A NUL byte is text Postgres cannot store, so the insert fails.
    await audit({ event: "test.bad\u0000event", actorType: "system", actorId: "system" });
    const lines = spy.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('"event":"audit_write_failed"') && l.includes('"actorId":"system"'))).toBe(true);
  });
});
