// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { SESSION_ENDED_EVENT, api, setOwnerToken } from "./api";

afterEach(() => {
  vi.unstubAllGlobals();
  setOwnerToken(null);
});

async function call(error: string) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error }), { status: 401 })));
  const ended = vi.fn();
  window.addEventListener(SESSION_ENDED_EVENT, ended);
  setOwnerToken("session-token");
  const failure = await api.changePassword("wrong", "password456").catch((e: Error) => e.message);
  window.removeEventListener(SESSION_ENDED_EVENT, ended);
  return { ended: ended.mock.calls.length, failure };
}

describe("401 handling", () => {
  it("keeps the session when only the typed password was wrong", async () => {
    expect(await call("invalid credentials")).toEqual({ ended: 0, failure: "That password is not correct." });
  });

  it("ends the session when the token itself was refused", async () => {
    expect((await call("unauthorized")).ended).toBe(1);
  });
});
