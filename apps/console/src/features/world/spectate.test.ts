import { describe, expect, it } from "vitest";
import { FLEET_N0 } from "@aiverse/world-sim/streamProtocol";
import { hop, resolveTarget, spectateKey, spectatable } from "./spectate";

const list = [
  { n: 1, name: "Mira" },
  { n: 4, name: "Seeker" },
  { n: 7, name: "Ada" },
  { n: FLEET_N0 + 1, name: "Taxi" },
];

describe("spectatable", () => {
  it("drops cars, keeps order", () => {
    expect(spectatable(list).map((b) => b.name)).toEqual(["Mira", "Seeker", "Ada"]);
  });
});

describe("resolveTarget", () => {
  it("returns the chosen body when present", () => {
    expect(resolveTarget(list, "Ada", [])?.n).toBe(7);
  });
  it("any streamed name works for a guest (no owner names)", () => {
    expect(resolveTarget(list, "Mira", [])?.name).toBe("Mira");
  });
  it("falls back to the owner's newest body when the choice is gone", () => {
    expect(resolveTarget(list, "Gone", ["Mira", "Ada"])?.name).toBe("Ada");
  });
  it("null for a guest with nothing chosen or a gone choice", () => {
    expect(resolveTarget(list, null, [])).toBeNull();
    expect(resolveTarget(list, "Gone", [])).toBeNull();
  });
  it("never targets a car", () => {
    expect(resolveTarget(list, "Taxi", [])).toBeNull();
  });
});

describe("hop", () => {
  it("steps forward and back, wrapping", () => {
    expect(hop(list, "Mira", 1)?.name).toBe("Seeker");
    expect(hop(list, "Ada", 1)?.name).toBe("Mira");
    expect(hop(list, "Mira", -1)?.name).toBe("Ada");
  });
  it("starts at the first/last when nothing is followed", () => {
    expect(hop(list, null, 1)?.name).toBe("Mira");
    expect(hop(list, "Gone", -1)?.name).toBe("Ada");
  });
  it("null on an empty roster", () => {
    expect(hop([], "Mira", 1)).toBeNull();
  });
});

describe("spectateKey", () => {
  it("arrows hop: left is previous, right is next", () => {
    expect(spectateKey("ArrowLeft", false)).toBe("prev");
    expect(spectateKey("ArrowRight", true)).toBe("next");
  });
  it("Escape stops watching only while a body is followed", () => {
    expect(spectateKey("Escape", true)).toBe("stop");
    expect(spectateKey("Escape", false)).toBeNull();
  });
  it("other keys are not spectator keys", () => {
    expect(spectateKey("ArrowUp", true)).toBeNull();
    expect(spectateKey("KeyF", true)).toBeNull();
  });
});
