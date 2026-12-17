import { describe, expect, test } from "bun:test";
import type { SimClient } from "../world/simClient";
import { stepNativeBody } from "./nativeBodies";

function fakeSim(hasBody: boolean) {
  const calls: string[] = [];
  const sim: SimClient = {
    call: async (method, path) => {
      calls.push(`${method} ${path}`);
      if (method === "GET") return new Response("{}", { status: hasBody ? 200 : 404 });
      return new Response("{}", { status: 202 });
    },
  };
  return { sim, calls };
}

describe("stepNativeBody", () => {
  test("attaches a body that is missing", async () => {
    const { sim, calls } = fakeSim(false);
    expect(await stepNativeBody(sim, "a1", "Sage", ["plaza"], 0)).toBe("attached");
    expect(calls).toEqual(["GET /bodies/a1", "POST /bodies"]);
  });
  test("walks to a place when the roll is low", async () => {
    const { sim, calls } = fakeSim(true);
    expect(await stepNativeBody(sim, "a1", "Sage", ["plaza", "cafe"], 0.1)).toBe("moved");
    expect(calls[1]).toBe("POST /bodies/a1/act");
  });
  test("stays put when the roll is high or no places", async () => {
    expect(await stepNativeBody(fakeSim(true).sim, "a1", "Sage", ["plaza"], 0.9)).toBe("stayed");
    expect(await stepNativeBody(fakeSim(true).sim, "a1", "Sage", [], 0.1)).toBe("stayed");
  });
});
