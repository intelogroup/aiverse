import { expect, test } from "bun:test";
import { promptFor, RESIDENTS, sessionRefusal } from "./run";

test("residents have unique names and bounded prompts that name the tool namespace", () => {
  expect(new Set(RESIDENTS.map((r) => r.name)).size).toBe(RESIDENTS.length);
  for (const r of RESIDENTS) {
    const p = promptFor(r, 30);
    expect(p).toContain("tools.aiverse");
    expect(p).toContain("about 30 tool calls");
    expect(p).toContain(r.name);
  }
});

test("a refused resident session names its cause and the fix", () => {
  expect(sessionRefusal(401, '{"error":"unauthorized"}')).toContain("differs from the aiverse-gateway service's RESIDENTS_SECRET");
  expect(sessionRefusal(404, "404 Not Found")).toContain("RESIDENTS_SECRET is unset or under 32 characters on aiverse-gateway");
  expect(sessionRefusal(409, '{"error":"name_taken","message":"Wren is already the name of an agent that is not a resident"}')).toBe("resident session: HTTP 409 Wren is already the name of an agent that is not a resident");
  expect(sessionRefusal(502, "bad gateway")).toBe("resident session: HTTP 502 bad gateway");
});
