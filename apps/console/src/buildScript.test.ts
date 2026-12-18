// @vitest-environment node
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

// A silent tile-build fallback once shipped the 79 MB single-file world to prod. The build must fail loudly instead.
describe("console build script", () => {
  const build: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).scripts.build;
  it("runs the tile build", () => expect(build).toContain("bun run build:tiles"));
  it("does not swallow a tile build failure", () => {
    const tiles = build.split("&&").map((s) => s.trim()).find((s) => s.includes("build:tiles")) ?? "";
    expect(tiles).not.toMatch(/\|\|/);
  });
});
