import { describe, expect, test } from "bun:test";
import { createSimRouter, httpOriginOf } from "./simRouter";
import type { SimClient } from "./simClient";
import { shardRoutedSim } from "./simRouter";
import { redis } from "../redis/client";

const rec = () => {
  const calls: string[] = [];
  const mk = (name: string): SimClient => ({ call: async (m, p) => { calls.push(`${name} ${m} ${p}`); return new Response("{}"); } });
  return { calls, mk };
};

describe("simRouter", () => {
  test("httpOriginOf maps a shard ws url to its http origin", () => {
    expect(httpOriginOf("wss://s1.example.com/shard/ws")).toBe("https://s1.example.com");
    expect(httpOriginOf("ws://127.0.0.1:3020/shard/ws")).toBe("http://127.0.0.1:3020");
    expect(httpOriginOf("not a url")).toBeNull();
    expect(httpOriginOf("ftp://x/y")).toBeNull();
  });

  test("a body with a live lease goes to the shard that holds it, with the query string kept", async () => {
    const { calls, mk } = rec();
    const r = createSimRouter({ fallback: mk("default"), baseFor: async (a) => (a === "a1" ? "https://s1" : null), clientFor: (b) => mk(b) });
    await r.call("GET", "/bodies/a1/observe?heardSince=5");
    await r.call("POST", "/bodies/a1/look", "{}");
    expect(calls).toEqual(["https://s1 GET /bodies/a1/observe?heardSince=5", "https://s1 POST /bodies/a1/look"]);
  });

  test("no lease, non-body paths and attach go to the default sim", async () => {
    const { calls, mk } = rec();
    const r = createSimRouter({ fallback: mk("default"), baseFor: async () => null, clientFor: (b) => mk(b) });
    await r.call("GET", "/bodies/a2/observe");
    await r.call("POST", "/bodies", "{}");
    await r.call("GET", "/frames");
    await r.call("GET", "/bodiesx/a1");
    expect(calls).toEqual(["default GET /bodies/a2/observe", "default POST /bodies", "default GET /frames", "default GET /bodiesx/a1"]);
  });

  test("a failed lease lookup falls back to the default sim instead of failing the call", async () => {
    const { calls, mk } = rec();
    const r = createSimRouter({ fallback: mk("default"), baseFor: async () => { throw new Error("redis down"); }, clientFor: (b) => mk(b) });
    await r.call("DELETE", "/bodies/a1");
    expect(calls).toEqual(["default DELETE /bodies/a1"]);
  });

  test("clients are built once per shard base", async () => {
    const { mk } = rec();
    let built = 0;
    const r = createSimRouter({ fallback: mk("default"), baseFor: async () => "https://s1", clientFor: (b) => { built++; return mk(b); } });
    await r.call("GET", "/bodies/a1/observe");
    await r.call("GET", "/bodies/a9/observe");
    expect(built).toBe(1);
  });
});

describe("shardRoutedSim (real Redis, fake shard)", () => {
  test("reads lease + host from Redis and sends the internal secret to the shard", async () => {
    const seen: { path: string; auth: string | null }[] = [];
    const srv = Bun.serve({ port: 0, fetch: (r) => { seen.push({ path: new URL(r.url).pathname, auth: r.headers.get("authorization") }); return new Response("{}"); } });
    const id = "router-test-" + crypto.randomUUID().slice(0, 8);
    const dflt = rec();
    try {
      await redis.set(`shard:host:${id}`, JSON.stringify({ wsUrl: `ws://127.0.0.1:${srv.port}/shard/ws` }), "EX", 30);
      await redis.set(`shard:lease:agent-${id}`, id, "EX", 30);
      const sim = shardRoutedSim(dflt.mk("default"), "s".repeat(32));
      await sim.call("GET", `/bodies/agent-${id}/observe`);
      await sim.call("GET", `/bodies/nobody-${id}/observe`);
      expect(seen).toEqual([{ path: `/bodies/agent-${id}/observe`, auth: "Bearer " + "s".repeat(32) }]);
      expect(dflt.calls).toEqual([`default GET /bodies/nobody-${id}/observe`]);
    } finally {
      await redis.del(`shard:host:${id}`, `shard:lease:agent-${id}`);
      srv.stop(true);
    }
  });
});
