import { describe, expect, test } from "bun:test";
import { explainAction, requestIdProblem } from "./actionProtocol";

test("a misnamed or nested field is named, not reported as a missing one", () => {
  for (const type of ["go_to", "run_to"]) {
    const message = explainAction({ type, target: { place: "stall-40" } })!;
    expect(message).toContain("unexpected field(s) target");
    expect(message).toContain(`{"type":"${type}","place":"stall-40"}`);
    expect(explainAction({ type, destination: "x" })).toContain(`{"type":"${type}","place":"shop-102"}`);
    expect(explainAction({ type, place: "stall-40" })).toBeNull();
    expect(explainAction({ type })).toContain("needs exactly one of");
  }
});

describe("requestIdProblem", () => {
  test("a valid id has no problem", () => {
    expect(requestIdProblem("w1")).toBeNull();
    expect(requestIdProblem("3d4c8f7f-8c5c-4b8d-8c15-e1c4bdc7a1c6")).toBeNull();
  });
  test("the refusal names what was sent, so a model can correct it (cold-world eval: 6 blind retries)", () => {
    expect(requestIdProblem(undefined)).toContain("id is missing");
    expect(requestIdProblem(12)).toContain("got the number 12");
    expect(requestIdProblem("walk_1")).toContain('got "walk_1"');
    expect(requestIdProblem("")).toContain('got ""');
    expect(requestIdProblem("x".repeat(81))).toContain("81 characters");
    for (const bad of [undefined, 12, "walk_1"]) expect(requestIdProblem(bad)).toContain('e.g. "w1"');
  });
});
