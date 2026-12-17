import { expect, test } from "bun:test";
import { httpSimClient } from "./simClient";

test("attach gets its own longer budget; every other call keeps the short one", async () => {
  // A sim that is slower than the short budget, as when many bodies spawn at once.
  const sim = Bun.serve({ port: 0, fetch: async () => (await Bun.sleep(300), new Response("ok")) });
  try {
    const client = httpSimClient(`http://127.0.0.1:${sim.port}`, "x".repeat(48), 100, 2000);
    expect((await client.call("POST", "/bodies", "{}")).status).toBe(200);
    await expect(client.call("GET", "/bodies/a/observe")).rejects.toThrow();
    await expect(client.call("DELETE", "/bodies/a")).rejects.toThrow();
  } finally {
    sim.stop(true);
  }
});
