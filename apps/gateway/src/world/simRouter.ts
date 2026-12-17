import { redis } from "../redis/client";
import { httpSimClient, type SimClient } from "./simClient";

// Per-body calls (`/bodies/{agentId}/…`) go to the shard that holds the body's lease (docs/SHARD-HOST-DESIGN.md step 6). Everything else
// (attach, world-wide reads such as /frames) and any body without a live lease keeps using the default sim, so with shards mode off the
// router is never built and behaviour is unchanged. A failed lookup also falls back: a Redis blip must not fail the act path.
const BODY_PATH = /^\/bodies\/([^/?#]+)/;

/** A shard host publishes its player-socket URL; its internal HTTP API shares that listener (SHARD-HOST-DESIGN.md open risk b). */
export function httpOriginOf(wsUrl: string): string | null {
  try {
    const u = new URL(wsUrl);
    if (u.protocol !== "ws:" && u.protocol !== "wss:") return null;
    return `${u.protocol === "wss:" ? "https:" : "http:"}//${u.host}`;
  } catch { return null; }
}

export type SimRouterDeps = {
  fallback: SimClient;
  /** HTTP base of the shard holding this body's lease, or null. */
  baseFor(agentId: string): Promise<string | null>;
  clientFor(base: string): SimClient;
};

export function createSimRouter(d: SimRouterDeps): SimClient {
  const clients = new Map<string, SimClient>();
  return {
    async call(method, path, body) {
      const m = BODY_PATH.exec(path);
      if (m) {
        let base: string | null = null;
        try { base = await d.baseFor(decodeURIComponent(m[1]!)); } catch { /* fall back */ }
        if (base) {
          let c = clients.get(base);
          if (!c) { c = d.clientFor(base); clients.set(base, c); }
          return c.call(method, path, body);
        }
      }
      return d.fallback.call(method, path, body);
    },
  };
}

async function shardBaseFor(agentId: string): Promise<string | null> {
  const shardId = await redis.get(`shard:lease:${agentId}`);
  if (!shardId) return null;
  const raw = await redis.get(`shard:host:${shardId}`);
  if (!raw) return null;
  try {
    const h = JSON.parse(raw) as { wsUrl?: unknown };
    return typeof h.wsUrl === "string" ? httpOriginOf(h.wsUrl) : null;
  } catch { return null; }
}

/** Gateway wiring: shard hosts share the sim's internal secret. */
export function shardRoutedSim(fallback: SimClient, secret: string): SimClient {
  return createSimRouter({ fallback, baseFor: shardBaseFor, clientFor: (base) => httpSimClient(base, secret) });
}
