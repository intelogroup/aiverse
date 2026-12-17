import { describe, expect, it } from "vitest";
// @ts-ignore -- the app tsconfig has no node types, and vitest empties CSS imports
import { readFileSync } from "node:fs";

const css: string = readFileSync("src/index.css", "utf8");
const token = (n: string) => css.match(new RegExp(`${n}:\\s*([^;]+);`))?.[1].trim() ?? (() => { throw new Error(`missing ${n}`); })();
const hex = (v: string) => [1, 3, 5].map((i) => parseInt(v.slice(i, i + 2), 16));
const lum = (rgb: number[]) => {
  const [r, g, b] = rgb.map((c) => c / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
const [r, g, b, a] = token("--lobby-glass").match(/[\d.]+/g)!.map(Number);
// Worst cases: the glass over pure white and over pure black.
const glassOn = (bg: number) => lum([r, g, b].map((c) => a * c + (1 - a) * bg));

describe("lobby tokens", () => {
  it.each(["--lobby-text", "--lobby-dim"])("%s reads at 4.5:1 over glass on white and black", (n) => {
    for (const bg of [0, 255]) expect(ratio(lum(hex(token(n))), glassOn(bg))).toBeGreaterThanOrEqual(4.5);
  });
  it("button text reads on the accent", () => {
    expect(ratio(lum(hex(token("--lobby-accent-text"))), lum(hex(token("--lobby-accent"))))).toBeGreaterThanOrEqual(4.5);
  });
});
