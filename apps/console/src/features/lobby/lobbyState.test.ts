import { describe, expect, it } from "vitest";
import { SELECTED_BODY_KEY, playableBodies, resolveSelectedBody, saveSelectedBody } from "./lobbyState";
import type { Agent } from "../../lib/api";

const agent = (id: string, over: Partial<Agent> = {}): Agent => ({
  id,
  name: id,
  agentCard: { capabilities: [] },
  status: "online",
  ...over,
});

function fakeStorage(init: Record<string, string> = {}) {
  const map = new Map(Object.entries(init));
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  };
}

describe("playableBodies", () => {
  it("drops killed bodies", () => {
    const list = [agent("a"), agent("b", { killedAt: "2026-12-01T00:00:00Z" })];
    expect(playableBodies(list).map((a) => a.id)).toEqual(["a"]);
  });
});

describe("resolveSelectedBody", () => {
  it("returns null with no bodies", () => {
    expect(resolveSelectedBody([], fakeStorage())).toBeNull();
  });
  it("falls back to the first body when nothing is stored", () => {
    expect(resolveSelectedBody([agent("a"), agent("b")], fakeStorage())).toBe("a");
  });
  it("restores the stored body when it still exists", () => {
    const s = fakeStorage({ [SELECTED_BODY_KEY]: "b" });
    expect(resolveSelectedBody([agent("a"), agent("b")], s)).toBe("b");
  });
  it("ignores a stored id that was deleted or killed", () => {
    const s = fakeStorage({ [SELECTED_BODY_KEY]: "gone" });
    expect(resolveSelectedBody([agent("a")], s)).toBe("a");
    const k = fakeStorage({ [SELECTED_BODY_KEY]: "b" });
    expect(resolveSelectedBody([agent("a"), agent("b", { killedAt: "x" })], k)).toBe("a");
  });
  it("survives a storage that throws", () => {
    const bad = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(resolveSelectedBody([agent("a")], bad)).toBe("a");
    expect(() => saveSelectedBody("a", bad)).not.toThrow();
  });
});
