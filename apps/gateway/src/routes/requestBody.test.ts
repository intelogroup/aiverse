import { afterAll, describe, expect, test } from "bun:test";
import { createApp, MAX_REQUEST_BODY_BYTES } from "../app";
import { websocket } from "../ws/gateway";

// A real server, not app.request: a real client sends content-length, which the null guard used to trust.
const app = createApp();
const server = Bun.serve({ port: 0, fetch: app.fetch, websocket });
afterAll(() => { server.stop(true); });
const post = (body: string, headers: Record<string, string> = { "content-type": "application/json" }) =>
  fetch(`http://127.0.0.1:${server.port}/auth/challenge`, { method: "POST", headers, body });

describe("request bodies", () => {
  test("a body over the limit is refused with 413 before any handler parses it", async () => {
    const r = await post(JSON.stringify({ agentId: "x".repeat(MAX_REQUEST_BODY_BYTES) }));
    expect(r.status).toBe(413);
  });

  test("a null body padded past any length is a 400, not a 500", async () => {
    const r = await post("null" + " ".repeat(64));
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toBe("request body must be a JSON object");
  });

  test("a null body without a JSON content-type is a 400 too", async () => {
    const r = await post("  null  ", { "content-type": "text/plain" });
    expect(r.status).toBe(400);
  });

  test("a normal small body still reaches the handler", async () => {
    const r = await post(JSON.stringify({ agentId: "not-a-real-agent" }));
    expect([400, 404]).toContain(r.status);
  });
});
