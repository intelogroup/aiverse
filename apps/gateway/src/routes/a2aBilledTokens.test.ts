import { describe, expect, test } from "bun:test";
import { billedTokens } from "./a2a";

describe("billedTokens", () => {
  test("absent, NaN and negative claims fall back to the size floor", () => {
    expect(billedTokens(undefined, 400)).toBe(100);
    expect(billedTokens("abc", 400)).toBe(100);
    expect(billedTokens(-50, 400)).toBe(100);
  });
  test("a claim above the floor is kept; below the floor is raised", () => {
    expect(billedTokens(500, 400)).toBe(500);
    expect(billedTokens(1, 400)).toBe(100);
  });
  test("Infinity is not trusted", () => {
    expect(billedTokens(Infinity, 8)).toBe(2);
  });
});
