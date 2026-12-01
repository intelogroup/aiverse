import { describe, expect, it } from "bun:test";
import { Glob } from "bun";

// Routes are the HTTP surface and sit on top: jobs, services, policy and world code
// never import them. Shared behaviour belongs in services/.
const ALLOWED = new Set([
  "middleware/adminAuth.ts -> routes/ownersShared",
  "world/docs.ts -> routes/cabinInvitations",
]);

describe("layering", () => {
  it("nothing below the routes imports a route module", async () => {
    const found: string[] = [];
    for await (const file of new Glob("**/*.ts").scan(import.meta.dir)) {
      if (file.includes(".test.") || file.startsWith("routes/") || file === "app.ts" || file === "index.ts") continue;
      const source = await Bun.file(`${import.meta.dir}/${file}`).text();
      for (const [, target] of source.matchAll(/(?:from|import\()\s*"(?:\.\.?\/)+(routes\/[\w.]+)"/g)) found.push(`${file} -> ${target}`);
    }
    expect(found.filter((edge) => !ALLOWED.has(edge))).toEqual([]);
  });
});
