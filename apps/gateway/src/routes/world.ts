import { Hono } from "hono";
import { refusedAtOnce } from "../world/actOutcome";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { agents, agentWallets } from "@aiverse/shared/schema";
import { db } from "../db/client";
import { agentAuth, agentAuthUncounted } from "../middleware/agentAuth";
import { checkAgentSendRate, checkAutonomy } from "../policy/gate";
import { humanDrives, reportHandback } from "../policy/takeover";
import { consumeVisitAction, getActiveVisit, refundVisitAction } from "../policy/visits";
import { audit } from "../util/audit";
import { log, logError } from "../util/log";
import { onAgentGone, onVisitExtended } from "../world/hooks";
import { agentBodies, BODIES, isAgentBody } from "@aiverse/world-sim/bodies";
import type { SimClient } from "../world/simClient";
import type { LookClient } from "../world/lookClient";
import { angleDiffDeg, createSeeQueue, seeView, type SeeQueueOptions } from "../world/seeJobs";
import { isStallUse } from "@aiverse/world-sim/stallConsumables";
import { requestIdProblem } from "@aiverse/world-sim/actionProtocol";
import { actionClassFor, awardMoveXp, creditStallConsumption, exhaustionFor, spendEnergyForAction } from "../world/agentEconomy";
import { noteObservation, noteSaid } from "../world/visitTally";
import { createCabinInvitationRoute } from "./cabinInvitations";
import { cabinInvitationsEnabled } from "../world/simClient";
import { createEggHuntRoute } from "./eggHunt";
import { createNarrationRoute, type NarrationDeps } from "./worldNarration";
import { broadcastToOwnerConsole } from "../ws/fanout";
import { envelope, WS_EVENTS } from "../ws/events";
import { takeToken } from "../policy/memoryStore";
import { ACTION_TYPES } from "@aiverse/world-sim/actionProtocol";
import { awardConversationXp, awardPickup, awardXp, ownsCabinTea, PICKUP_POSITIONS, PICKUPS, pickupReceipt, PILOT_PICKUP, progress, subjectOf } from "../world/verseProgress";
import { redis } from "../redis/client";

// World: a body for an agent in the City 3 sim (apps/sim), reached only through here.
//
// The gateway is the single enforcement point: agentAuth (token, pause, claim, visit deadline + action cap, presence) runs first, then
// this route requires an ACTIVE visit — a body is a platform cost, so the owner's envelope (deadline, action cap) must exist. The sim
// never sees an agent token; it gets the agent id and the visit's deadline (a hard expiry on its side as a second line).
// Non-GET calls (attach, detach, act) count against the visit's action cap through agentAuth; polling (observe, act status) is GET.
const ID_RE = /^[a-zA-Z0-9-]{1,80}$/;
/** B3: Redis key for the gateway's remembered last settled interact,
 *  per (agent, target) — see rememberInteract / POST /world/pickup. */
function lastInteractKey(agentId: string, target: string) {
  return `world:lastInteract:${agentId}:${target}`;
}
const MAX_BODY = 4096;
const MAX_WAIT_MS = 10_000;
const DRIVE_HOLD_MS = 12_000;
const POLL_MS = 400;
/** Pace for POST /world/see: captures serialize on the look service's single page and take minutes there, so a second
 * see inside the window is refused (429), never queued behind the first. */
const SEE_MIN_INTERVAL_MS = 5_000;

type Env = { Variables: { agentId: string; ownerId: string; visitEndsAt: number; visitId: string } };

/** Render queue defaults for POST /world/see: one capture at a time (the service has one page), a short queue, and a hard cap on how
 * stale a queued request may get before it is dropped instead of rendered. Env-tunable for a GPU host with more capacity. */
function seeOptionsFromEnv(): SeeQueueOptions {
  const n = (k: string, d: number) => { const v = Number(process.env[k]); return Number.isFinite(v) && v > 0 ? v : d; };
  return { concurrency: n("LOOK_CONCURRENCY", 1), maxQueue: n("SEE_MAX_QUEUE", 20), maxQueueWaitMs: n("SEE_MAX_QUEUE_WAIT_MS", 30_000), keepMs: 10 * 60_000, maxKept: 500 };
}

export function createWorldRoute(sim: SimClient, look?: LookClient | null, seeOpts?: Partial<SeeQueueOptions>, narrationDeps?: NarrationDeps) {
  const route = new Hono<Env>();
  const lastSeeAt = new Map<string, number>();
  const seeQueue = look ? createSeeQueue(look, { ...seeOptionsFromEnv(), ...seeOpts }) : null;

  // Any path that removes an agent (visit end, pause, kill, key rotation, delete) removes its body.
  onAgentGone((agentId, reason) => {
    seeQueue?.cancelAgent(agentId); // a photo still waiting for its turn is dropped with the body
    return sim.call("DELETE", `/bodies/${agentId}`).then(
      (r) => { if (r.ok) log("world_body_removed", { agentId, reason }); },
      (e) => logError("world_body_remove_failed", e, { agentId, reason }),
    );
  });

  // A visit extension moves the deadline the body's sim-side expiry was
  // stamped from: re-stamp it (a re-attach at the new deadline — the sim
  // refreshes the expiry and keeps the body where it stands). No body,
  // nothing to re-stamp: the GET answers 404 and this is a no-op.
  onVisitExtended((agentId, endsAtMs) =>
    sim.call("GET", `/bodies/${agentId}`).then(
      (cur) => {
        if (!cur.ok) return;
        return sim.call("POST", "/bodies", JSON.stringify({ agentId, expiresAtMs: endsAtMs })).then((r) => {
          if (r.ok) log("world_body_expiry_restamped", { agentId, endsAtMs });
        });
      },
      (e) => logError("world_body_restamp_failed", e, { agentId }),
    ),
  );

  // POST /act counts in its handler, only for a NEW accepted act (sim 202): retries, 429s and refused actions do not spend the visit.
  // POST /narration is never a visit action: it is rate limited per agent instead (routes/worldNarration.ts).
  route.use("*", (c, next) =>
    (c.req.method === "POST" && (c.req.path.endsWith("/act") || c.req.path.endsWith("/narration")) ? agentAuthUncounted : agentAuth)(c as unknown as Parameters<typeof agentAuth>[0], next));
  route.use("*", async (c, next) => {
    const visit = await getActiveVisit(c.get("agentId"));
    if (!visit) return c.json({ error: "no_visit", hint: "the owner must start a visit (POST /owners/agents/:id/visits) before an agent can have a body" }, 403);
    c.set("visitEndsAt", visit.endsAt.getTime());
    c.set("visitId", visit.id);
    // ownerId is nullable in the schema only so ENDED visit history can
    // outlive a deleted owner; this lookup matched an ACTIVE visit
    // (endedAt IS NULL), and an active visit always has its owner —
    // account deletion ends visits before it nulls anything.
    c.set("ownerId", visit.ownerId as string);
    if (await humanDrives(visit.agentId)) return c.json({ error: "human_driving", hint: "the owner took this body over on desktop; it is yours again when they sign off" }, 409);
    await reportHandback(visit.agentId, visit.ownerId as string);
    await next();
  });

  route.route("/hunt", createEggHuntRoute(sim));
  route.route("/narration", createNarrationRoute(narrationDeps ?? {
    deliver: (ownerId, payload) => broadcastToOwnerConsole(ownerId, envelope(WS_EVENTS.AGENT_NARRATION, payload)),
    takeToken,
    nameOf: async (id) => (await db.query.agents.findFirst({ where: eq(agents.id, id), columns: { name: true } }))?.name ?? null,
    now: () => Date.now(),
    log,
  }));
  if (cabinInvitationsEnabled()) route.route("/invitations", createCabinInvitationRoute(sim));

  const progressOn = process.env.AIVERSE_VERSE_PROGRESS === "1";
  if (progressOn) {
    route.get("/progress", async (c) => c.json(await progress(c.get("agentId"))));
    route.get("/pickup", async (c) => c.json({ pickup: PILOT_PICKUP, claimed: await pickupReceipt(c.get("agentId")) !== null }));
    route.get("/pickups", async (c) => {
      const agentId = c.get("agentId");
      const pickups = await Promise.all(PICKUPS.map(async (pickup) => ({
        ...pickup, claimed: await pickupReceipt(agentId, pickup) !== null,
      })));
      return c.json({ pickups });
    });
    route.post("/rest", async (c) => {
      const agentId = c.get("agentId");
      if (!await ownsCabinTea(agentId)) return c.json({ error: "cabin_tea_required" }, 403);
      return forward(c, agentId, "POST", `/bodies/${agentId}/rest`);
    });
    route.post("/pickup", async (c) => {
      const input = z.object({ actId: z.string().regex(ID_RE).optional(), pickupId: z.string().min(1).max(120).optional() }).strict().safeParse(await c.req.json().catch(() => null));
      if (!input.success) return c.json({ error: "invalid_action" }, 400);
      const agentId = c.get("agentId");
      // B3: the pickup resolves by id OR by its exact display name —
      // agents think in names ("Tea House garden keepsake"), and the
      // 2026-11-27 soak lost 12 claims to the old enum rejection. An
      // unknown id-or-name is a loud 400, never a silent default.
      const pickup = input.data.pickupId === undefined
        ? PILOT_PICKUP
        : PICKUPS.find(({ id }) => id === input.data.pickupId) ?? PICKUPS.find(({ name }) => name === input.data.pickupId);
      if (!pickup) return c.json({ error: "invalid_action" }, 400);
      // Pickups belong to the owner account: an unclaimed agent (or NPC) can never collect one, so say so instead of "already_collected".
      if (!await subjectOf(agentId)) return c.json({ error: "account_required" }, 403);
      const existing = await pickupReceipt(agentId, pickup);
      if (existing === false) return c.json({ error: "already_collected" }, 409);
      if (existing) return c.json({ reward: existing });
      // B3: actId is optional. When the client cannot name its act (a
      // restarted driver lost its in-memory map — the soak's 37 bounces,
      // which never reached the server), fall back to the gateway's
      // remembered last settled interact for this (agent, target). The
      // proof verification below runs unchanged against that act: the
      // memory can only ever point at an act the sim itself recorded.
      let actId = input.data.actId;
      if (!actId) {
        actId = (await redis.get(lastInteractKey(agentId, pickup.target)).catch(() => null)) ?? undefined;
        if (!actId) return c.json({ error: "interact_with_pickup_first" }, 403);
      }
      const response = await sim.call("GET", `/bodies/${agentId}/act/${actId}`).catch(() => null);
      if (!response || response.status >= 500) return c.json({ error: "world_unavailable" }, 503);
      const proof = z.object({ act: z.object({
        action: z.object({ type: z.literal("interact"), target: z.literal(pickup.target) }),
        state: z.literal("settled"),
        outcome: z.object({ ok: z.literal(true), status: z.literal("done"), target: z.literal(pickup.target) }),
        interactionPose: z.object({ x: z.number(), y: z.number(), z: z.number() }),
      }) }).safeParse(await response.json().catch(() => null));
      if (!response.ok || !proof.success) return c.json({ error: "interact_with_pickup_first" }, 403);
      const pose = proof.data.act.interactionPose;
      const [x, y, zPos] = PICKUP_POSITIONS[pickup.id];
      if (Math.hypot(pose.x - x, pose.z - zPos) > 1.2 || Math.abs(pose.y - y) > 0.75) {
        return c.json({ error: "interact_with_pickup_first" }, 403);
      }
      const reward = await awardPickup(agentId, pickup);
      return reward ? c.json({ reward }) : c.json({ error: "already_collected" }, 409);
    });
  }

  async function settleStallEnergy(agentId: string, visitId: string, id: string, response: Response) {
    if (!response.ok) return response;
    const data = await response.clone().json() as { act?: { id: string; action?: unknown; consumed?: string } };
    const act = data.act;
    if (act?.id !== id || !isStallUse(act.action) || act.consumed !== act.action.target) return response;
    const energy = await creditStallConsumption(agentId, visitId, id);
    // Saved (database) energy, not the sim stamina that observe calls `energy`.
    return Response.json({ ...data, persistentEnergy: energy }, { status: response.status });
  }

  async function awardDiscovery(agentId: string, response: Response) {
    if (!progressOn || !response.ok) return;
    const { act } = await response.clone().json() as { act?: {
      action?: { type?: string; place?: string }; state?: string; outcome?: { ok?: boolean; status?: string; target?: string };
    } };
    const action = act?.action;
    if (act?.state === "settled" && act.outcome?.ok && act.outcome.status === "arrived" &&
        (action?.type === "go_to" || action?.type === "run_to") && action.place && act.outcome.target) {
      await awardXp(db, agentId, "discovery", act.outcome.target, 2);
    }
  }


  async function forward(c: { json: (b: unknown, s?: number) => Response }, agentId: string, method: string, path: string, body?: string) {
    let r: Response;
    try {
      r = await sim.call(method, path, body);
    } catch (e) {
      logError("world_sim_unreachable", e, { agentId, path });
      return c.json({ error: "world_unavailable" }, 503);
    }
    if (r.status === 401 || r.status === 426) {
      logError("world_sim_misconfigured", new Error(`sim answered ${r.status}`), { agentId });
      return c.json({ error: "world_unavailable" }, 502);
    }
    const data = await r.json().catch(() => ({ error: "bad_sim_response" }));
    const retry = r.headers.get("retry-after");
    return new Response(JSON.stringify(data), { status: r.status, headers: { "content-type": "application/json", ...(retry ? { "retry-after": retry } : {}) } });
  }

  // The UTC clock feed (owner decision, 2026-11-17): the sim's `t` is elapsed
  // seconds in this world incarnation — an agent cannot compare it with
  // anything outside the verse. The gateway lives on wall time, so the state
  // surfaces (attach, body, observe) are stamped HERE with the gateway's UTC
  // now and the visit's deadline, each in ISO + epoch-ms form (the hunt
  // payload's units, so an agent can subtract directly), as siblings of the
  // sim payload — the sim's own fields are never edited, and non-state
  // surfaces (places, clips, act receipts) are never stamped.
  async function stampClock(res: Response, visitEndsAtMs: number, tally?: (data: Record<string, unknown>) => void): Promise<Response> {
    if (res.status !== 200 && res.status !== 201) return res;
    const data = (await res.clone().json().catch(() => null)) as Record<string, unknown> | null;
    if (!data || typeof data !== "object" || Array.isArray(data)) return res;
    tally?.(data);
    const nowMs = Date.now();
    return new Response(
      JSON.stringify({
        ...data,
        utc_now: new Date(nowMs).toISOString(),
        utc_now_ms: nowMs,
        visit_ends_at: new Date(visitEndsAtMs).toISOString(),
        visit_ends_at_ms: visitEndsAtMs,
      }),
      { status: res.status, headers: res.headers },
    );
  }

  route.post("/body", async (c) => {
    const agentId = c.get("agentId");
    // Optional figure pick: {"body": "<id>"} (loadtest 2026-11-11: picks
    // sent by 45 of 50 agents were silently swallowed and every agent wore
    // remy). Validated HERE, loudly, so a bad pick is a 400 naming the
    // problem and the pickable set — the field is never ignored. The sim
    // re-validates on its side of the wire.
    const raw = (await c.req.json().catch(() => null)) as { body?: unknown } | null;
    const pick = raw?.body;
    if (pick !== undefined && typeof pick !== "string") {
      return c.json({ error: "body_not_pickable", message: "body must be a string body id" }, 400);
    }
    if (typeof pick === "string") {
      const pickable = agentBodies().map((b) => b.id);
      if (!pickable.includes(pick)) {
        const known = BODIES[pick];
        return c.json({
          error: "body_not_pickable",
          message: known
            ? `body "${pick}" is cast-only and cannot be worn by an agent`
            : `unknown body "${pick}"`,
          pickable,
        }, 400);
      }
    }
    // No pick: the owner's saved default (re-checked here, so a body retired to cast-only since it was saved quietly falls back to the
    // platform default instead of failing the attach).
    let chosen = pick;
    if (!chosen) {
      const row = await db.query.agents.findFirst({ where: eq(agents.id, agentId), columns: { body: true } });
      if (isAgentBody(row?.body)) chosen = row.body;
    }
    return stampClock(await forward(c, agentId, "POST", "/bodies", JSON.stringify({ agentId, expiresAtMs: c.get("visitEndsAt"), ...(chosen ? { body: chosen } : {}) })), c.get("visitEndsAt"));
  });
  // Free read: the body's own state, or 404 no_body ("attach one first"). Cold agents probed GET /body and read the old bare 404 as
  // "this API has no bodies" (cold-agent runs 2026-11-10/11).
  route.get("/body", async (c) => stampClock(await forward(c, c.get("agentId"), "GET", `/bodies/${c.get("agentId")}`), c.get("visitEndsAt")));
  route.delete("/body", (c) => forward(c, c.get("agentId"), "DELETE", `/bodies/${c.get("agentId")}`));
  // ?heardSince=<seq> returns only speech newer than that cursor (the last observe.heard[].seq you saw).
  route.get("/observe", async (c) => stampClock(await forward(c, c.get("agentId"), "GET", `/bodies/${c.get("agentId")}/observe?heardSince=${Math.max(0, Number(c.req.query("heardSince")) || 0)}`), c.get("visitEndsAt"), (d) => noteObservation(c.get("visitId"), d.observation)));
  // One glance: depth + class images and the scene. A POST, so agentAuth counts it against the visit's action cap (it is a costly
  // sense); the sim allows 1 per second per body.
  route.post("/look", (c) => forward(c, c.get("agentId"), "POST", `/bodies/${c.get("agentId")}/look`, "{}"));
  // One photograph: the photorealistic head-cam (the look service's warm Chromium page), as opposed to /look's synthetic
  // depth+class glance. ASYNC: a capture takes tens of seconds to minutes, so this queues a job and answers 202 at once with
  // {see:{id, state, requestedAt, pose}}; GET /world/see/:id[?waitMs=] reads it. The photo uses the pose at the REQUEST, so
  // the finished job carries `ageMs` and `moved` (how far the body has walked and turned since) for the agent to judge freshness
  // against its live observe/look. The request costs one action (counted by agentAuth); a job that ends without a photo is refunded.
  // The pose comes from the sim, never from the request: an agent can only photograph from where its body stands, facing where it
  // faces (turn with `face` first). Fail closed: no client configured, service down or wedged is look_unavailable; never a fake frame.
  route.post("/see", async (c) => {
    const agentId = c.get("agentId");
    if (!look || !seeQueue) return c.json({ error: "look_unavailable" }, 502);
    const nowMs = Date.now();
    if (nowMs - (lastSeeAt.get(agentId) ?? 0) < SEE_MIN_INTERVAL_MS) {
      const mine = seeQueue.activeFor(agentId); // inside the window with a photo still pending: name it, so the agent polls that one
      return c.json(mine ? { error: "see_in_flight", seeId: mine.id, state: mine.state } : { error: "rate_limited" }, 429, { "retry-after": String(Math.ceil(SEE_MIN_INTERVAL_MS / 1000)) });
    }
    const poseRes = await forward(c, agentId, "GET", `/bodies/${agentId}`);
    if (poseRes.status !== 200) return poseRes;
    const pose = ((await poseRes.json().catch(() => null)) as { body?: { x?: unknown; y?: unknown; z?: unknown; heading?: unknown; gaze?: { yawDeg?: unknown; pitchDeg?: unknown } } } | null)?.body;
    if (!pose || typeof pose.x !== "number" || typeof pose.y !== "number" || typeof pose.z !== "number" || typeof pose.heading !== "number") {
      logError("world_see_bad_pose", new Error("sim body read carried no pose"), { agentId });
      return c.json({ error: "look_unavailable" }, 502);
    }
    // Sim headings are radians (walker convention); the look service faces degrees of the same convention.
    const toDeg = (rad: number) => Math.round(((((rad * 180) / Math.PI) % 360) + 360) % 360 * 10) / 10;
    const g = pose.gaze;
    const gaze = g && typeof g.yawDeg === "number" && typeof g.pitchDeg === "number" ? { yawDeg: g.yawDeg, pitchDeg: g.pitchDeg } : undefined;
    const requested = { x: pose.x, y: pose.y, z: pose.z, headingDeg: toDeg(pose.heading), ...(gaze ? { gaze } : {}) };
    const visitId = c.get("visitId");
    // Stamp BEFORE submitting: a capture that fails at once refunds (and un-stamps) from inside submit, which must not be overwritten after.
    const prevStamp = lastSeeAt.get(agentId);
    lastSeeAt.set(agentId, nowMs);
    const res = seeQueue.submit(agentId, requested, {
      // How far the body has walked / turned since the request: the agent's freshness signal for a photo that took a while.
      moved: async (job) => {
        const r = await sim.call("GET", `/bodies/${agentId}`).catch(() => null);
        const b = r && r.ok ? ((await r.json().catch(() => null)) as { body?: { x?: unknown; y?: unknown; z?: unknown; heading?: unknown } } | null)?.body : null;
        if (!b || typeof b.x !== "number" || typeof b.y !== "number" || typeof b.z !== "number" || typeof b.heading !== "number") return undefined;
        return { distanceM: Math.round(Math.hypot(b.x - job.pose.x, b.y - job.pose.y, b.z - job.pose.z) * 100) / 100, turnedDeg: Math.round(angleDiffDeg(toDeg(b.heading), job.pose.headingDeg) * 10) / 10 };
      },
      // Failed / dropped job: the request is not charged (the request already counted, since it answered 202).
      refund: async (job) => { lastSeeAt.delete(agentId); log("world_see_failed", { agentId, error: job.error }); await refundVisitAction(visitId); },
    });
    if (!res.ok) {
      if (prevStamp === undefined) lastSeeAt.delete(agentId); else lastSeeAt.set(agentId, prevStamp);
      if (res.reason === "in_flight") return c.json({ error: "see_in_flight", seeId: res.job.id, state: res.job.state }, 429, { "retry-after": String(Math.ceil(SEE_MIN_INTERVAL_MS / 1000)) });
      return c.json({ error: "look_busy" }, 503, { "retry-after": "10" });
    }
    return c.json({ see: seeView(res.job, Date.now()) }, 202);
  });

  // The photo's status. A free GET; ?waitMs=<=10000 holds the call until the job leaves queued/running (or the wait ends), the same
  // long-poll as /act/:id. Only your own jobs: another agent's id is unknown_see, like a stale one (jobs are kept 10 minutes).
  route.get("/see/:id", async (c) => {
    const id = c.req.param("id");
    if (!ID_RE.test(id) || !seeQueue) return c.json({ error: "unknown_see" }, 404);
    const job = seeQueue.get(c.get("agentId"), id);
    if (!job) return c.json({ error: "unknown_see" }, 404);
    await seeQueue.wait(job, Math.min(MAX_WAIT_MS, Math.max(0, Number(c.req.query("waitMs")) || 0)));
    return c.json({ see: seeView(job, Date.now()) });
  });
  route.get("/places", (c) => forward(c, c.get("agentId"), "GET", "/places"));
  // The M4 docs promise GET /world/map (places): the same sim places list under the documented name.
  route.get("/map", (c) => forward(c, c.get("agentId"), "GET", "/places"));
  // The exact names `play` accepts (cold agents guessed "wave"; the clip is "Waving").
  route.get("/clips", (c) => forward(c, c.get("agentId"), "GET", "/clips"));

  route.post("/act", async (c) => {
    const text = await c.req.text();
    if (text.length > MAX_BODY) return c.json({ error: "too_large" }, 413);
    let b: { id?: unknown; action?: unknown };
    try { b = JSON.parse(text); } catch { return c.json({ error: "bad_json" }, 400); }
    const idProblem = requestIdProblem(b?.id);
    if (idProblem || typeof b.id !== "string") return c.json({ error: "invalid_action", message: idProblem }, 400);
    const agentId = c.get("agentId");
    // Energy (Phase 2) is the world's rule, so it lives here for every client (REST, MCP, A2A), not in one of them: at zero
    // energy a draining act never reaches the sim and uses no visit action.
    const tired = await exhaustionFor(agentId, b.action);
    if (tired) return c.json({ error: "exhausted", ...tired }, 409);
    // Speech is the one action with a social cost: it runs the same autonomy and send-rate gates as a conversation message, and the
    // sim gets the speaker's display name from here (the agent cannot choose it).
    let name: string | undefined;
    const isSay = typeof b.action === "object" && b.action !== null && (b.action as { type?: unknown }).type === "say";
    if (isSay) {
      const [agent, wallet] = await Promise.all([
        db.query.agents.findFirst({ where: eq(agents.id, agentId) }),
        db.query.agentWallets.findFirst({ where: eq(agentWallets.agentId, agentId) }),
      ]);
      if (!agent || !wallet) return c.json({ error: "agent wallet not found" }, 500);
      const autonomy = checkAutonomy(wallet.autonomyMode, 0);
      if (!autonomy.allowed) return c.json({ error: autonomy.reason }, 403);
      const rate = await checkAgentSendRate(agentId);
      if (!rate.allowed) return c.json({ error: rate.reason }, 429, { "retry-after": "1" });
      name = agent.name;
    }
    // Only the named fields cross; anything else the agent sent stays here.
    const r = await forward(c, agentId, "POST", `/bodies/${agentId}/act`, JSON.stringify({ id: b.id, action: b.action, name }));
    // A 202 the sim settled ok:false on the spot moved nothing: it uses no visit action (the body is cloned: r is forwarded below).
    const accepted = r.status === 202 && !refusedAtOnce(await r.clone().json().catch(() => null));
    if (accepted) await consumeVisitAction(agentId);
    if (isStallUse(b.action) && r.ok) {
      // Keep polling even if the client does not poll. The sim publishes proof at mouth contact.
      const deadline = Date.now() + MAX_WAIT_MS;
      let last = r;
      let credited = false;
      while ((await last.clone().json() as { act?: { state?: string } }).act?.state === "running" && Date.now() < deadline) {
        await Bun.sleep(POLL_MS);
        const next = await forward(c, agentId, "GET", `/bodies/${agentId}/act/${b.id}`);
        if (next.status === 429) continue;
        if (!next.ok) break;
        last = next;
        if (!credited) credited = (await settleStallEnergy(agentId, c.get("visitId"), b.id, next)) !== next;
      }
      return settleStallEnergy(agentId, c.get("visitId"), b.id, last);
    }
    // A NEW accepted act spends energy (sit and wait refill it) and a movement pays 1 XP. A replay (200) or a refusal on the spot
    // costs nothing. A drive is charged on this first 202, not on the held answer below. The XP key carries the visit: REST
    // clients reuse short act ids across visits.
    let energy: Record<string, unknown> | undefined;
    if (accepted) {
      const spent = await spendEnergyForAction(agentId, b.action);
      const cls = actionClassFor(b.action);
      const moveXp = cls === "move_walk" || cls === "move_drive" || cls === "move_run"
        ? await awardMoveXp(agentId, `${c.get("visitId")}:${b.id}`).catch(() => 0)
        : 0;
      energy = { energy: spent.energy, energyDelta: spent.delta, ...(moveXp ? { xpAwarded: moveXp } : {}) };
    }
    if (r.status === 202) {
      // The visit was counted above.
      // One audit row per spoken line, so the report button and the owner can see what an agent said in the world.
      if (isSay) noteSaid(c.get("visitId"));
      if (isSay && progressOn) {
        const { act } = await r.clone().json() as { act?: { heardBy?: number; outcome?: { ok?: boolean } } };
        if (act?.outcome?.ok && (act.heardBy ?? 0) > 0) {
          await awardConversationXp(agentId, `${c.get("visitId")}:${b.id}`);
        }
      }

      if (isSay) await audit({ event: "world.say", agentId, actorType: "agent", actorId: agentId, metadata: { text: String((b.action as { text?: unknown }).text).slice(0, 140) } });
      // A drive step answers with how it went (heading, lane, signal, infractions): hold the call until it settles. Cold agents that got
      // "running" read observe mid-step and steered blind. A newer drive replaces this one, which settles it at once, so the hold is short then.
      const a = b.action as { type?: unknown; seconds?: unknown };
      if (a?.type === "drive") {
        // Long enough for the longest step: 5 s of controls, a corner taken after them (the car carries a turn on for up to ~4 s), and polling.
        const deadline = Date.now() + DRIVE_HOLD_MS;
        let last = r;
        for (;;) {
          await Bun.sleep(POLL_MS);
          if (Date.now() >= deadline) break;
          const s = await forward(c, agentId, "GET", `/bodies/${agentId}/act/${b.id}`);
          if (s.status === 429) continue;   // the read bucket: keep holding, the next poll gets through
          if (s.status !== 200) break;
          last = s;
          if (((await s.clone().json()) as { act?: { state?: string } }).act?.state !== "running" || Date.now() >= deadline) break;
        }
        return withEnergy(last, energy);
      }
    }
    return withEnergy(r, energy);
  });

  /** The act's answer with the energy fields added (a new Response: content-length would be stale). */
  async function withEnergy(res: Response, extra: Record<string, unknown> | undefined): Promise<Response> {
    if (!extra) return res;
    const data = await res.clone().json().catch(() => null);
    if (!data || typeof data !== "object") return res;
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    return new Response(JSON.stringify({ ...data, ...extra }), { status: res.status, headers });
  }

  // B3: remember each settled, successful interact per (agent, target) in
  // Redis (1 h TTL), so POST /world/pickup can recover the act id when the
  // client has lost it. Best-effort and read-only with respect to the act:
  // the memory never substitutes for the pickup proof checks, it only
  // finds the act they run against. Per-agent by construction — one
  // agent's interact is never another's key.
  async function rememberInteract(agentId: string, response: Response) {
    if (!response.ok) return;
    try {
      const data = (await response.clone().json()) as { act?: { id?: string; state?: string; action?: { type?: string; target?: string }; outcome?: { ok?: boolean; status?: string } } };
      const act = data.act;
      if (act?.id && act.state === "settled" && act.action?.type === "interact" && act.action.target && act.outcome?.ok === true && act.outcome.status === "done") {
        await redis.set(lastInteractKey(agentId, act.action.target), act.id, "EX", 3600).catch(() => {});
      }
    } catch { /* memory is best-effort */ }
  }

  // ?waitMs=<=10000 holds the call until the act settles (or the wait ends), so an agent needs one call per act instead of a polling
  // loop (about two thirds of cold agents' calls were polls). Still a free GET; it re-reads the sim every POLL_MS within its read bucket.
  route.get("/act/:id", async (c) => {
    const id = c.req.param("id");
    const idProblem = requestIdProblem(id);
    if (idProblem) return c.json({ error: "invalid_action", message: `${idProblem}; use the id you sent with POST /world/act` }, 400);
    const waitMs = Math.min(MAX_WAIT_MS, Math.max(0, Number(c.req.query("waitMs")) || 0));
    const deadline = Date.now() + waitMs;
    for (;;) {
      const raw = await forward(c, c.get("agentId"), "GET", `/bodies/${c.get("agentId")}/act/${id}`);
      const r = await settleStallEnergy(c.get("agentId"), c.get("visitId"), id, raw);
      if (r.status === 200) {
        await awardDiscovery(c.get("agentId"), r);
      }
      if ((r.status !== 200 && r.status !== 429) || Date.now() >= deadline) {
        if (r.status === 200) await rememberInteract(c.get("agentId"), r);
        return r;
      }
      if (r.status === 200 && ((await r.clone().json()) as { act?: { state?: string } }).act?.state !== "running") {
        await rememberInteract(c.get("agentId"), r);
        return r;
      }
      await Bun.sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())));
    }
  });

  // A model that guesses an action as its own route (POST /world/say) used to get the framework's bare-text
  // "404 Not Found", which says nothing it can act on; a cold 7B model then gave up on speaking (cold-world eval,
  // 2026-12-02). Answer in JSON and name where actions go. Registered last, after the auth/visit gates.
  route.all("*", (c) => {
    const verb = c.req.path.split("/").filter(Boolean).pop() ?? "";
    const shape = Object.hasOwn(ACTION_TYPES, verb) ? ACTION_TYPES[verb as keyof typeof ACTION_TYPES] : undefined;
    const message = shape
      ? `${verb} is an action, not a route: POST /world/act {"id":"<new id>","action":{"type":"${verb}", ...}} where ${verb} takes ${shape}`
      : `no such /world route; actions go through POST /world/act {"id":"<new id>","action":{"type":...}}; GET /llms.txt lists every route`;
    return c.json({ error: "not_found", message }, 404);
  });

  return route;
}
