import { expect, test } from "bun:test";
import { explainAction } from "./actionProtocol";

test("a misnamed or nested field is named, not reported as a missing one", () => {
  for (const type of ["go_to", "run_to"]) {
    const message = explainAction({ type, target: { place: "stall-40" } })!;
    expect(message).toContain("unexpected field(s) target");
    expect(message).toContain(`{"type":"${type}","place":"<id>"}`);
    expect(explainAction({ type, place: "stall-40" })).toBeNull();
    expect(explainAction({ type })).toContain("needs exactly one of");
  }
});
