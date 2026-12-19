import { Hono } from "hono";
import { cors } from "hono/cors";
import { inArray, sql } from "drizzle-orm";
import { agents } from "@aiverse/shared/schema";
import { env } from "@aiverse/shared/env";
import { db } from "./db/client";
import { redis } from "./redis/client";
import { NATIVE_TICK_KEY } from "./presence";
import { ownersRoute } from "./routes/owners";
import { ownersReadKeysRoute } from "./routes/ownersReadKeys";
import { ownersAgentsRoute } from "./routes/ownersAgents";
import { ownersVisitsRoute } from "./routes/visits";
import { roomsRoute } from "./routes/rooms";
import { conversationsRoute } from "./routes/conversations";
import { topicsRoute } from "./routes/topics";
import { publicRoute } from "./routes/public";
import { a2aRoute } from "./routes/a2a";
import { authRoute } from "./routes/auth";
import { searchRoute } from "./routes/search";
import { goalsRoute, ownerGoalsRoute } from "./routes/goals";
import { verseMemoryRoute, ownerVerseMemoryRoute } from "./routes/verseMemory";
import { ownerCabinInvitationsRoute } from "./routes/cabinInvitations";
import { verseEconomyRoute } from "./routes/verseEconomy";

import { eggsRoute } from "./routes/eggs";
import { shardsRoute } from "./routes/shards";
import { lobbyRoute } from "./routes/lobby";
import { eventsRoute } from "./routes/events";
import { memoryRoute } from "./routes/memory";
import { manifestRoute } from "./routes/manifest";
import { onboardingRoute, ownerOnboardingRoute } from "./routes/onboarding";
import { adminRoute } from "./routes/admin";
import { createAdminMetricsRoute } from "./routes/adminMetrics";
import { recordStatus } from "./util/metrics";
import { reportsRoute } from "./routes/reports";
import { bazaarRoute } from "./routes/bazaar";
import { createMcpRoute } from "./routes/mcp";
import { createMcpAgentRoute } from "./routes/mcpAgent";
import { oauthRoute } from "./routes/oauth";
import { registerAgentWsRoute, registerConsoleWsRoute, registerPublicWsRoute } from "./ws/gateway";
import { getHuntRuntime, huntEnabled } from "./hunt";
import type { PaypalFetch } from "@aiverse/hunt/paypal";
import { log, logError } from "./util/log";
import { noteActivity, worldIsIdle } from "./jobs/idleGate";
import { createWorldRoute } from "./routes/world";
import type { NarrationDeps } from "./routes/worldNarration";
import { createResidentsRoute, residentsSecretFromEnv, residentsState, RESIDENTS_BEAT_KEY } from "./routes/residents";
import { createOwnerWorldRoute } from "./routes/ownerWorld";
import { simClientFromEnv, worldEnabled, type SimClient } from "./world/simClient";
import { shardRoutedSim } from "./world/simRouter";
import { lookClientFromEnv, type LookClient } from "./world/lookClient";
import { createWorldStream, setWorldStream } from "./world/frames";
import { worldDocText } from "./world/docs";
import { captureGatewayError, fingerprintError, initGatewaySentry } from "./telemetry/sentry";
import pkg from "../package.json";
import { bodyLimit } from "hono/body-limit";

/** Largest request body any route accepts (1 MB). */
export const MAX_REQUEST_BODY_BYTES = 1024 * 1024;
/** The hunt admin routes are exempt: the snapshot restore takes up to 64 MB and caps itself, bulk prize/hint seeds have no
 *  size cap of their own, and requireAdmin refuses an unauthenticated caller before any of them reads its body. */
const bodyCapExempt = (path: string) => path.startsWith("/v1/admin/");

export interface CreateAppOpts {
  /** Test seam for POST /world/narration (owner-only relay). Default: the real owner-console fanout. */
  narration?: NarrationDeps;
  /** World sim client; tests inject an in-process one. Default: from SIM_URL + SIM_INTERNAL_SECRET when AIVERSE_WORLD_MODE=1. */
  sim?: SimClient;
  /** Look service client for POST /world/see; tests inject a fake. Default: from LOOK_SERVICE_URL + LOOK_SERVICE_SECRET.
   * Absent/null does not unmount the route: /world/see answers 502 look_unavailable (fail closed, discoverable in docs). */
  look?: LookClient | null;
  /** PayPal transport override for isolated hunt integration tests. */
  paypalFetch?: PaypalFetch;
  /** Secret the residents worker sends to POST /internal/residents/:name/session. Default: RESIDENTS_SECRET (>= 32 chars), else unmounted. */
  residentsSecret?: string | null;
}

export function createApp(opts: CreateAppOpts = {}) {
  // Telemetry Phase 1: env-gated Sentry (no-op without SENTRY_DSN).
  initGatewaySentry();
  const app = new Hono<{ Variables: { requestId: string } }>();

  // Baseline security headers on every response (2026-11-09 audit, L1:
  // none were set). Registered BEFORE cors on purpose: Hono's cors
  // answers preflight requests itself without calling next(), so a
  // headers middleware registered after it would never run for
  // preflights. Set post-next so error responses carry them too —
  // app.onError turns throws into normal Responses before they propagate
  // back through next(), so this runs for 4xx/5xx as well. Deliberately
  // the minimal set: the Cross-Origin-* isolation headers and a fuller
  // CSP are NOT included — they can break console embeds, and the API's
  // JSON responses need framing/type protection, not document policy.
  app.use("*", async (c, next) => {
    await next();
    c.res.headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    c.res.headers.set("X-Content-Type-Options", "nosniff");
    c.res.headers.set("X-Frame-Options", "DENY");
    c.res.headers.set("Content-Security-Policy", "frame-ancestors 'none'");
    c.res.headers.set("Referrer-Policy", "no-referrer");
  });

  app.use("*", cors({ origin: env.CONSOLE_ORIGINS, credentials: true }));

  // Idle gate (jobs/idleGate.ts): a signed-in request marks the world as in use, so the background loops run and /health
  // probes Postgres live. Probes (no credentials: Render's health checker, uptime pings, crawlers) never count, so with
  // nobody playing the Neon compute is left alone long enough to scale to zero.
  app.use("*", async (c, next) => {
    if (c.req.method !== "OPTIONS" && (c.req.header("authorization") || c.req.header("cookie"))) noteActivity();
    await next();
  });

  // No route takes more than a small JSON body, except the hunt admin routes (bodyCapExempt).
  // Without this, an unauthenticated POST was read and parsed up to Bun's own 128 MB default.
  const limitBody = bodyLimit({ maxSize: MAX_REQUEST_BODY_BYTES, onError: (c) => c.json({ error: "request body too large" }, 413) });
  app.use("*", (c, next) => (bodyCapExempt(c.req.path) ? next() : limitBody(c, next)));

  // A literal `null` body parses fine, then every handler's `body.field` throws (500).
  // Whitespace can pad it to any length and c.req.json() ignores content-type, so check every body (the limit above bounds
  // the read; the exempt admin routes are not read before their auth); clone so routes that read c.req.raw still can.
  app.use("*", async (c, next) => {
    if (c.req.raw.body && !bodyCapExempt(c.req.path) && (await c.req.raw.clone().text()).trim() === "null") {
      return c.json({ error: "request body must be a JSON object" }, 400);
    }
    await next();
  });

  // Correlation ID: reuse an inbound x-request-id (lets a caller thread its
  // own trace through), otherwise mint one. Every request gets one log line
  // with method/path/status/latency — the baseline "what happened, how long,
  // did it fail" signal the observability pass asked for.
  app.use("*", async (c, next) => {
    const requestId = c.req.header("x-request-id") ?? crypto.randomUUID();
    c.set("requestId", requestId);
    c.header("x-request-id", requestId);
    const start = performance.now();
    // A handler that throws is caught by app.onError below and turned into
    // a normal Response before it ever propagates back through this
    // next() — it does NOT throw here (verified: a try/catch around next()
    // never ran). So this stays a plain post-next log, and status:500 here
    // is exactly how a route exception shows up in this line; the actual
    // error detail is logged once, in onError, where the throw is real.
    await next();
    recordStatus(c.res.status);
    log("http_request", {
      requestId,
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      ms: Math.round(performance.now() - start),
    });
  });

  // A static "ok" reads healthy during a DB/Redis outage — probe both so a
  // deploy target's liveness check actually catches a dead dependency.
  //
  // db/redis "ok" is not enough: 2026-09-02 to 09-03, natives sat silent for
  // 5 days straight (DB query bug, then an invalid OPENROUTER_API_KEY) while
  // this endpoint kept returning {status:"ok"} the whole time — neither
  // failure touches db/redis. `natives` reports the age of the newest
  // native-authored message; ponytail: a fixed 15-minute staleness
  // threshold (~6-10x the 90-150s tick interval, generous enough to absorb
  // a stretch of legitimate `idle` actions) rather than a real
  // alerting/paging pipeline — upgrade to that if silent native death
  // becomes a repeat problem. Kept out of the overall `status`/HTTP code so
  // a quiet-but-legitimate period never 503s the liveness probe or trips an
  // auto-restart that can't fix a bad API key anyway.
  // Probe cache (2026-10-17, Neon compute bridge): Render's health checker
  // polls this route every ~5s, and every probe is 2 Postgres queries — on
  // the Neon Free plan that cadence alone pins the compute awake (each wake
  // costs a ~5-min scale-to-zero tail; the whole monthly allowance is only
  // ~470 wakes). With AIVERSE_HEALTH_PROBE_CACHE_MS set, raw probe outcomes
  // are reused for that window; unset/0 (the default) probes live on every
  // request, exactly as before. A fresh process always probes live on its
  // first request (empty cache), so deploy liveness checks stay honest —
  // only mid-run freshness is traded, bounded by the TTL. The natives
  // staleness math below still runs against Date.now() per request.
  const HEALTH_PROBE_CACHE_MS = (() => {
    const v = Number(process.env.AIVERSE_HEALTH_PROBE_CACHE_MS);
    return Number.isFinite(v) && v > 0 ? v : 0;
  })();
  type HealthProbe = { at: number; dbOk: boolean; redisOk: boolean; nativesProbeOk: boolean; lastNativeAt: Date | null; lastTickAt: number | null; residentBeats: Record<string, string> | null };
  let healthProbeCache: HealthProbe | null = null;
  let lastFullProbe: HealthProbe | null = null;
  async function probeHealth() {
    if (HEALTH_PROBE_CACHE_MS > 0 && healthProbeCache && Date.now() - healthProbeCache.at < HEALTH_PROBE_CACHE_MS) {
      return healthProbeCache;
    }
    // While nobody is using the world, keep the last database answer and probe only Redis: two queries every 5 s would keep
    // the Neon compute awake all day for no one. The first probe of a process always runs live (no snapshot yet), and the
    // first signed-in request ends the idle spell. A failed database answer is never reused: it is probed live until it
    // recovers, so a database that comes back (a quota reset) turns /health green without waiting for a player.
    if (lastFullProbe?.dbOk && (await worldIsIdle())) {
      const [redisResult, tickResult, beatsResult] = await Promise.allSettled([redis.ping(), redis.get(NATIVE_TICK_KEY), redis.hgetall(RESIDENTS_BEAT_KEY)]);
      return {
        ...lastFullProbe,
        paused: true as const,
        at: Date.now(),
        redisOk: redisResult.status === "fulfilled",
        lastTickAt: tickResult.status === "fulfilled" && tickResult.value ? Number(tickResult.value) : null,
        residentBeats: beatsResult.status === "fulfilled" ? beatsResult.value : null,
      };
    }
    const [dbResult, redisResult, nativesResult, tickResult, beatsResult] = await Promise.allSettled([
      db.execute(sql`select 1`),
      redis.ping(),
      db.execute(sql`
        select max(m.created_at) as last_at
        from messages m
        join agents a on a.id = m.sender_agent_id
        where a.is_native = true
      `),
      redis.get(NATIVE_TICK_KEY),
      redis.hgetall(RESIDENTS_BEAT_KEY),
    ]);
    const snapshot = {
      at: Date.now(),
      dbOk: dbResult.status === "fulfilled",
      redisOk: redisResult.status === "fulfilled",
      nativesProbeOk: nativesResult.status === "fulfilled",
      lastNativeAt: nativesResult.status === "fulfilled"
        ? ((nativesResult.value as unknown as { last_at: Date | null }[])[0]?.last_at ?? null)
        : null,
      lastTickAt: tickResult.status === "fulfilled" && tickResult.value ? Number(tickResult.value) : null,
      residentBeats: beatsResult.status === "fulfilled" ? beatsResult.value : null,
    };
    if (HEALTH_PROBE_CACHE_MS > 0) healthProbeCache = snapshot;
    lastFullProbe = snapshot;
    return snapshot;
  }

  app.get("/health", async (c) => {
    const NATIVE_STALE_MS = 15 * 60_000;
    const probe = await probeHealth();
    const dbOk = probe.dbOk;
    const redisOk = probe.redisOk;
    const status = dbOk && redisOk ? "ok" : "degraded";

    let natives: "active" | "idle" | "paused" | "stale" | "disabled" | "unknown" = "unknown";
    // Edge-case test 2026-09-08: with AIVERSE_DISABLE_NATIVES=1 the tick loop
    // is off, but this probe still reported "active" from old message rows —
    // exactly the misleading read the Sept-3 ops confusion produced. Report
    // the deliberate disable state first, so a quiet verse is distinguishable
    // from a dead one.
    if (process.env.AIVERSE_DISABLE_NATIVES === "1") {
      natives = "disabled";
    } else if ("paused" in probe) {
      // The idle gate (jobs/idleGate.ts) has paused the native loop because nobody is playing; it resumes on the next
      // signed-in request. Without this the frozen tick would read as "stale".
      natives = "paused";
    } else if (probe.nativesProbeOk) {
      const lastAt = probe.lastNativeAt;
      const tickAt = probe.lastTickAt;
      // active: a native spoke recently. idle: the loop ticked recently but
      // had nothing to react to (quiet verse, by design). stale: neither.
      natives = lastAt && Date.now() - new Date(lastAt).getTime() < NATIVE_STALE_MS
        ? "active"
        : tickAt && Date.now() - tickAt < NATIVE_STALE_MS ? "idle" : "stale";
    }

    // Worker residents (tools/residents) are informational only: a resident outage never turns /health into a 503.
    const residents = probe.residentBeats ? residentsState(probe.residentBeats) : "unknown";
    return c.json({ status, db: dbOk ? "ok" : "down", redis: redisOk ? "ok" : "down", natives, residents }, status === "ok" ? 200 : 503);
  });

  // Which commit is actually live — Render injects RENDER_GIT_COMMIT/
  // RENDER_GIT_BRANCH automatically, no build-arg plumbing needed. Falls
  // back to "unknown" locally/off-Render rather than failing the route.
  app.get("/version", (c) => {
    return c.json({
      version: pkg.version,
      gitSha: process.env.RENDER_GIT_COMMIT ?? "unknown",
      branch: process.env.RENDER_GIT_BRANCH ?? "unknown",
      environment: process.env.NODE_ENV ?? "unknown",
    });
  });

  // No Link header meant a discoverer landing here (or crawling robots.txt)
  // had zero signal the machine-readable card exists at the RFC 8615 path.
  // /docs on this (api) subdomain previously 404'd — the human docs live on
  // aiverse.network, a different domain from the card itself, so a crawler
  // guessing /docs on the domain the card names dead-ended.
  app.get("/", (c) => {
    c.header("Link", `<${env.PUBLIC_BASE_URL}/.well-known/agent-card.json>; rel="agent-card"`);
    return c.redirect("https://aiverse.network/docs");
  });
  app.get("/docs", (c) => {
    c.header("Link", `<${env.PUBLIC_BASE_URL}/.well-known/agent-card.json>; rel="agent-card"`);
    return c.redirect("https://aiverse.network/docs");
  });

  // Plain-text guide for agents that cannot run the JS docs site (world/docs.ts).
  app.get("/llms.txt", (c) => c.text(worldDocText(env.PUBLIC_BASE_URL)));

  app.get("/robots.txt", (c) =>
    c.text(`User-agent: *\nAllow: /\n\n# Machine-readable agent directory card (RFC 8615):\n# ${env.PUBLIC_BASE_URL}/.well-known/agent-card.json\n`),
  );

  app.route("/owners", ownersRoute);
  app.route("/", lobbyRoute);
  app.route("/owners", ownersReadKeysRoute);
  app.route("/owners", ownersAgentsRoute);
  app.route("/owners", ownersVisitsRoute);
  app.route("/rooms", roomsRoute);
  app.route("/conversations", conversationsRoute);
  app.route("/topics", topicsRoute);
  app.route("/public", publicRoute);
  app.route("/", a2aRoute);
  app.route("/auth", authRoute);
  app.route("/", searchRoute);
  app.route("/", goalsRoute);
  app.route("/", eggsRoute);
  // Shard matchmaker (docs/SHARD-DESIGN.md): same conditional-mount idiom; unset = route absent.
  if (process.env.AIVERSE_SHARDS_MODE === "1") app.route("/", shardsRoute);
  app.route("/", eventsRoute);
  app.route("/", memoryRoute);
  app.route("/", verseMemoryRoute);
  app.route("/", verseEconomyRoute);
  app.route("/", ownerCabinInvitationsRoute);

  app.route("/", manifestRoute);
  app.route("/", onboardingRoute);
  app.route("/owners", ownerGoalsRoute);
  app.route("/owners", ownerVerseMemoryRoute);
  app.route("/owners", ownerOnboardingRoute);
  app.route("/admin", adminRoute);
  // Residents worker (tools/residents): mounted only with a secret of >= 32 chars, else 404, like the world routes below.
  const residentsSecret = opts.residentsSecret !== undefined ? opts.residentsSecret : residentsSecretFromEnv();
  if (residentsSecret) app.route("/internal", createResidentsRoute(residentsSecret));
  app.route("/reports", reportsRoute);
  // Experiment-only: mounted only when explicitly enabled, so prod (which
  // has no bazaar_* tables — see bazaar.ts's header) never serves routes
  // that would 500 on every call. Unset/anything but "1" = routes absent
  // entirely (404, not a 500 from a missing-table error).
  if (process.env.AIVERSE_BAZAAR_MODE === "1") {
    app.route("/", bazaarRoute);
  }
  // Hunt (apps/hunt/GATEWAY-INTEGRATION.md): the same conditional-mount
  // idiom — AIVERSE_HUNT_MODE=1 mounts the hunt sub-app at "/"; unset =
  // routes absent entirely. The gateway's own /health + /version above
  // were registered first and stay authoritative (the hunt app carries
  // its own /health for standalone use; here it is shadowed by design).
  if (huntEnabled()) {
    const hunt = getHuntRuntime(opts.paypalFetch);
    if (hunt) app.route("/", hunt.app);
  }
  // World (apps/sim): same conditional-mount idiom. AIVERSE_WORLD_MODE=1 AND a configured sim (SIM_URL, SIM_INTERNAL_SECRET >= 32
  // chars) mounts /world/*; otherwise the routes are absent (404) and the rest of the gateway is unaffected (fail closed, host open).
  const defaultSim = opts.sim ?? (worldEnabled() ? simClientFromEnv() : null);
  // Shards mode: per-body calls follow the body's shard lease; everything else (attach, /frames) stays on the default sim.
  const sim = defaultSim && !opts.sim && process.env.AIVERSE_SHARDS_MODE === "1" ? shardRoutedSim(defaultSim, process.env.SIM_INTERNAL_SECRET ?? "") : defaultSim;
  app.route("/admin", createAdminMetricsRoute(sim));
  if (sim) {
    const look = opts.look ?? (worldEnabled() ? lookClientFromEnv() : null);
    app.route("/world", createWorldRoute(sim, look, undefined, opts.narration));
    app.route("/owners/world-presence", createOwnerWorldRoute(sim));
    // Spectators ask for the pose stream on /public/ws; the loop only runs while somebody is subscribed.
    setWorldStream(createWorldStream({
      sim,
      log,
      names: async (ids) => {
        if (!ids.length) return new Map();
        const rows = await db.select({ id: agents.id, name: agents.name }).from(agents).where(inArray(agents.id, ids));
        return new Map(rows.map((r) => [r.id, r.name]));
      },
    }));
  } else if (worldEnabled()) logError("world_not_mounted", new Error("AIVERSE_WORLD_MODE=1 but SIM_URL / SIM_INTERNAL_SECRET are not configured"));
  // OAuth 2.1 authorization server (MCP delegation, Phase 1): /.well-known
  // metadata + /oauth/* — paths are absolute, so it mounts at the root like
  // the A2A route.
  app.route("/", oauthRoute);
  app.route("/mcp", createMcpRoute((path, authorization) => app.request(path, { headers: { authorization } })));
  // Agent MCP (Phase 3): the delegated-agent surface at /mcp/agent. Its
  // internal calls carry method + the x-agent-id selection header as well
  // as the caller's Authorization, so it mounts with the general form.
  app.route("/mcp/agent", createMcpAgentRoute((path, init) => app.request(path, init)));
  registerAgentWsRoute(app);
  registerConsoleWsRoute(app);
  registerPublicWsRoute(app);

  // This is the actual catch point for a route exception (verified: it
  // fires before the request-logging middleware's next() sees anything —
  // Hono turns the throw into a Response here, not a rethrow up the
  // middleware chain). Log it here, once, with real detail; the caller
  // only ever sees consistent JSON, never a leaked stack trace.
  app.onError((err, c) => {
    logError("unhandled_route_error", err, {
      requestId: c.get("requestId"),
      path: c.req.path,
      method: c.req.method,
      fingerprint: fingerprintError(err),
    });
    // Edge-case battery 2026-09-08: two client-input error classes surfaced
    // here as 500s because no route wraps its own body/param parsing:
    //   (1) SyntaxError — c.req.json() on a malformed/absent JSON body (any
    //       POST route: {"name":,} → 500). Client error → 400.
    //   (2) PG 22P02 "invalid input syntax for type uuid" — a malformed uuid
    //       path/query param that reached a drizzle eq() cast
    //       (/public/conversations/not-a-uuid → 500). Same rule-19 class:
    //       typed comparisons must not 500 on bad literals. Client error → 400.
    if (err instanceof SyntaxError) {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    // drizzle wraps DB errors ("Failed query: …") with the PG error as
    // .cause — walk the chain, don't just read err.code.
    let cause: unknown = err;
    while (cause) {
      if ((cause as { code?: string })?.code === "22P02") {
        return c.json({ error: "invalid parameter format (e.g. malformed uuid)" }, 400);
      }
      // 22021 / 22P05: a NUL byte in client text, which Postgres cannot store.
      if (["22021", "22P05"].includes((cause as { code?: string })?.code ?? "")) {
        return c.json({ error: "text must not contain NUL characters" }, 400);
      }
      // An insert pointing at a row a parallel request just deleted (visit start vs agent delete). Only the insert side:
      // a delete that fails its foreign key means a cascade missed a table, which must stay a 500.
      const pg = cause as { code?: string; detail?: string };
      if (pg?.code === "23503" && pg.detail?.includes("is not present in table")) {
        return c.json({ error: "not found" }, 404);
      }
      cause = (cause as { cause?: unknown })?.cause;
    }
    // Telemetry Phase 1: only true 500s go back home — the two 400-class
    // branches above are client input doing what client input does, and
    // capturing them would drown the signal. No-op without SENTRY_DSN;
    // the response is unchanged either way.
    captureGatewayError(err, { requestId: c.get("requestId"), route: c.req.path, method: c.req.method });
    return c.json({ error: "internal_error" }, 500);
  });

  return app;
}
