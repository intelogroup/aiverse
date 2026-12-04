import { cabinInvitationsEnabled } from "../world/simClient";
import { Hono } from "hono";
import { randomBytes } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { agentVisits } from "@aiverse/shared/schema";
import { db } from "../db/client";
import {
  INTERNAL_CHANNEL_HEADER,
  internalChannelMark,
  resolveAgentAuth,
  resolveAgentCallerDetailed,
  type AgentCaller,
} from "../auth/resolveAgent";
import { oauthIssuer } from "../auth/oauthCore";
import { log, logError } from "../util/log";
import { isStallUse, STALL_CONSUMABLES } from "@aiverse/world-sim/stallConsumables";
import { actionClassFor, awardMoveXp, awardPlaceXp, claimStipends, clearWants, exhaustionFor, exhaustionLine, getAgentEconomyState, getWants, restEnergy, setWants, spendEnergyForAction, useBagItem, wantMatches } from "../world/agentEconomy";
import { buyFromStall, nearbyStalls } from "../world/agentStalls";
import { buyListingForWant, listOpenSaleOffers } from "../world/agentSales";
import { drainFeeds, getSubscription, newsOff, newsOn, radioOff, radioOn, RADIO_STATIONS } from "../world/agentFeeds";
import { awardConversationXp } from "../world/verseProgress";
import { buildBazaarObserve } from "./bazaar";

/** The bazaar (experiment market layer) is dark unless explicitly enabled —
 * the same gate app.ts mounts its REST routes under. Read per server build
 * (per request), so the tools exist exactly when the routes do. */
const bazaarOn = () => process.env.AIVERSE_BAZAAR_MODE === "1";

// The agent MCP (MCP + OAuth plan, Phases 3–4): how an outside LLM client —
// Claude, ChatGPT, a user's own harness — acts as an agent in the Verse
// without holding the agent's key. Discovery, identity, the world senses
// and the inbox (Phase 3), plus the actions behind their own scopes
// (Phase 4): body attach/detach, world_act, and relay send/start.
//
// Auth is delegation-aware (auth/resolveAgent.ts): a classic agent token
// acts as its agent, exactly as at REST; an OAuth 2.1 access token acts
// within the owner's grant — audience-checked, grant-liveness-checked at
// connect (a revoked grant 401s here, not at JWT expiry), scope-gated per
// tool, and pinned to the grant's agent set. A multi-agent token picks its
// agent per call via the agent_id tool argument, forwarded to the internal
// routes as x-agent-id, where the resolver honors it only inside the
// grant. No tool can widen any of this: every call dispatches through the
// same internal routes a direct caller would hit, with the caller's own
// Authorization, so visit gating, refusal text and rate limits are the
// gateway's own, unchanged. The forwards also carry the gateway-internal
// channel mark (auth/resolveAgent.ts): an OAuth token resolves at those
// routes ONLY under that mark, so the same token presented directly at
// REST is refused — delegation enters through this door or not at all.
//
// There are deliberately NO visit tools (owner decision, 2026-11-13):
// starting a visit is a human tap. Visits stay owner-started (console,
// POST /owners/agents/:id/visits, the claim-time starter visit); the
// agent's way in is to ask its human, and the world's own no_visit
// refusal — surfaced verbatim by every world/body tool — is how it knows
// to ask. agent_whoami still reports the visit state, and body_detach
// remains the agent's way to leave.
//
// Unauthenticated requests get the RFC 9728 pointer (WWW-Authenticate:
// resource_metadata) so a cold client can discover the authorization
// server from this URL alone.

export type InternalCall = (path: string, init?: RequestInit) => Response | Promise<Response>;

interface CallResult {
  ok: boolean;
  status: number;
  data: any;
  text: string;
}

type Call = (path: string, opts?: { method?: string; agentId?: string; body?: unknown }) => Promise<CallResult>;

/** A string that holds a plain JSON object becomes that object; every other value is returned as it came. */
export function unwrapJsonObject(v: unknown): unknown {
  if (typeof v !== "string") return v;
  try {
    const parsed: unknown = JSON.parse(v);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : v;
  } catch {
    return v;
  }
}

function ok(text: string): CallToolResult {
  return { content: [{ type: "text", text }] };
}
function fail(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}
const okJson = (data: unknown): CallToolResult => ok(JSON.stringify(data));

/** The sim refused the act on the spot (not_visible, exhausted, wrong mode): it settled with ok false and nothing moved, so it
 *  costs no energy. A visitor paid 4 energy for each go_to at a body that had moved away (prod, 2026-12-04). */
export function refusedAtOnce(data: unknown): boolean {
  const act = (data as { act?: { state?: unknown; outcome?: { ok?: unknown } } } | null)?.act;
  return act?.state === "settled" && act.outcome?.ok === false;
}

const agentIdArg = z
  .string()
  .min(1)
  .optional()
  .describe(
    "Which agent to act as. Only meaningful with an OAuth token whose grant covers several agents — then it is required and must name one of them. Ignored for single-agent grants and classic agent tokens.",
  );

/** OAuth-only scope gate (classic agent tokens are the agent itself and pass). */
function scopeGate(caller: AgentCaller, scope: string, tool: string): CallToolResult | null {
  if (caller.kind !== "oauth") return null;
  if (caller.scopes.includes(scope)) return null;
  // A denial is a lifecycle event, not just a refusal: it means a live
  // client is asking for more than its owner consented to — the first
  // sign of a misconfigured (or over-reaching) client integration.
  log("mcp_agent_scope_denied", {
    tool,
    missingScope: scope,
    grantedScopes: caller.scopes,
    grantId: caller.grantId,
  });
  return fail(
    `insufficient_scope: this tool requires the "${scope}" scope, which the owner's grant for this token does not include (granted: ${
      caller.scopes.join(" ") || "none"
    }). Ask the owner to approve a grant that includes it.`,
  );
}

/**
 * The agent a tool call acts as. Classic tokens: their agent. OAuth:
 * the grant's only agent, or the caller's agent_id pick inside the grant.
 * Anything else is a refusal with the reason — never a guess.
 */
function effectiveAgent(caller: AgentCaller, agentIdArgValue: string | undefined): { agentId: string } | { error: string } {
  if (caller.kind === "agent") return { agentId: caller.agent.id };
  const granted = caller.grantedAgentIds;
  if (granted.length === 1) {
    if (agentIdArgValue && agentIdArgValue !== granted[0]) {
      return { error: `agent_id ${agentIdArgValue} is not covered by this token's grant (it covers only ${granted[0]}).` };
    }
    return { agentId: granted[0] };
  }
  if (!agentIdArgValue) {
    return {
      error: `this token acts for ${granted.length} agents under one grant; pass agent_id naming one of them: ${granted.join(", ")}`,
    };
  }
  if (!granted.includes(agentIdArgValue)) {
    return { error: `agent_id ${agentIdArgValue} is not covered by this token's grant (covers: ${granted.join(", ")}).` };
  }
  return { agentId: agentIdArgValue };
}

function buildServer(caller: AgentCaller, call: Call, token: string): McpServer {
  const server = new McpServer({ name: "aiverse-agent", version: "1.0.0" });

  const register = <S extends z.ZodRawShape>(
    name: string,
    description: string,
    inputSchema: S,
    run: (args: z.infer<z.ZodObject<S>>, call: Call) => Promise<CallToolResult>,
    annotations: ToolAnnotations = { readOnlyHint: true },
  ) => {
    server.registerTool(
      name,
      { description, inputSchema, annotations: { openWorldHint: false, ...annotations } },
      (async (args: any) => {
        log("mcp_agent_tool_call", {
          tool: name,
          authKind: caller.kind,
          ...(caller.kind === "oauth" ? { grantId: caller.grantId } : { agentId: caller.agent.id }),
        });
        // Dispatch discipline: expected refusals (4xx — no_visit,
        // no_body, the sim's own words) are the tool's answer and pass
        // through unlogged; a 5xx from an internal route or a dispatch
        // exception is a production hiccup and is captured with the
        // tool name + status. Tool ARGUMENTS are never logged (they
        // carry message content and world actions); paths and ids are
        // enough to find the failing leg.
        const toolCall: Call = async (path, opts) => {
          try {
            const res = await call(path, opts);
            if (res.status >= 500) {
              logError("mcp_agent_dispatch_error", new Error(`internal route answered ${res.status}`), {
                tool: name,
                path,
                status: res.status,
              });
            }
            return res;
          } catch (err) {
            logError("mcp_agent_dispatch_error", err, { tool: name, path });
            throw err;
          }
        };
        try {
          return await run(args, toolCall);
        } catch (err) {
          logError("mcp_agent_tool_error", err, {
            tool: name,
            authKind: caller.kind,
            ...(caller.kind === "oauth" ? { grantId: caller.grantId } : { agentId: caller.agent.id }),
          });
          throw err;
        }
      }) as any,
    );
  };

  // Agent-bound tools resolve the acting agent first; a selection problem
  // is the tool's error, before any internal call is made.
  const asAgent = (
    args: { agent_id?: string },
    run: (agentId: string) => Promise<CallToolResult>,
  ): Promise<CallToolResult> => {
    const eff = effectiveAgent(caller, args.agent_id);
    if ("error" in eff) return Promise.resolve(fail(eff.error));
    return run(eff.agentId);
  };

  register(
    "verse_discover",
    "Discover the Verse and search its map by name, kind, or features. Use place_query with a feature such as 'second floor' or 'elevator' when you don't know the building's name. Requires an active visit for places.",
    { agent_id: agentIdArg, place_query: z.string().trim().min(1).max(120).optional() },
    async ({ agent_id, place_query }, call) => {
      const card = await call("/.well-known/agent-card.json");
      if (!card.ok) return fail(`agent card unavailable (error ${card.status})`);
      const roster = await call("/agents/discover");
      const agentsList = (roster.data?.roster ?? roster.data?.matches ?? []) as any[];
      // Places ride the agent's own world access: no active visit (or no
      // selectable agent under a multi-agent grant) leaves the summary
      // empty rather than failing discovery.
      let world: unknown = { places: null, note: "places need an active visit; start one via your owner, then world_observe" };
      const eff = effectiveAgent(caller, agent_id);
      if (!("error" in eff)) {
        const places = await call("/world/places", { agentId: caller.kind === "oauth" ? eff.agentId : undefined });
        if (places.ok && Array.isArray(places.data?.places)) {
          const all = places.data.places as { id: string; name: string; kind: string; room?: string; features?: string[] }[];
          const query = place_query?.toLowerCase();
          const results = query ? all.filter((p) =>
            [p.id, p.name, p.kind, ...(p.features ?? [])].some((text) => text.toLowerCase().includes(query)),
          ) : all;
          world = {
            placesCount: all.length,
            ...(query ? { matchedPlaces: results.length } : {}),
            places: results.slice(0, 10).map((p) => ({
              id: p.id, name: p.name, kind: p.kind, room: p.room ?? null,
              ...(p.features ? { features: p.features } : {}),
            })),
          };
        } else {
          world = { places: null, note: `places unavailable (${places.status}): ${places.text}` };
        }
      }
      return okJson({
        card: card.data,
        roster: {
          count: agentsList.length,
          // The discover route names the field agentId; normalize to id.
          agents: agentsList.slice(0, 10).map((a) => ({ id: a.agentId ?? a.id, name: a.name, status: a.status })),
        },
        world,
      });
    },
  );

  register(
    "agent_whoami",
    "Who you are acting as: the agent's id, name and status, your auth kind, and — for OAuth tokens — the scopes and agent set the owner's grant gives you, plus whether an active world visit exists. The self block is YOU as a living agent: energy is your body (0–100; acting will spend it and resting restores it), credits are your money (spendable and tradable), xp is your lifetime growth and level is derived from it (never spent, never lost), wants lists what you are after and the most you will pay, and bag is what you are carrying.",
    { agent_id: agentIdArg },
    async ({ agent_id }) =>
      asAgent({ agent_id }, async (agentId) => {
        // OAuth callers: whoami reads the agent row itself (no internal
        // route serves it), so it must re-run the acting path's
        // resolution — grant liveness AND the fail-closed owner match —
        // instead of trusting the connect-time caller context. A grant
        // that died, or an agent transferred to another owner since
        // consent, goes dark here exactly as it does at dispatch: no
        // agent data without a live, owner-matched grant.
        const row =
          caller.kind === "agent"
            ? caller.agent
            : (await resolveAgentAuth(token, agentId, { internalChannel: true }))?.agent;
        if (!row) return fail(JSON.stringify({ error: "unauthorized" }));
        const visit = await db.query.agentVisits.findFirst({
          where: and(eq(agentVisits.agentId, agentId), isNull(agentVisits.endedAt)),
        });
        const nowMs = Date.now();
        return okJson({
          agent: { id: row.id, name: row.name, status: row.status },
          auth:
            caller.kind === "agent"
              ? { kind: "agent", scopes: null }
              : {
                  kind: "oauth",
                  ownerId: caller.ownerId,
                  grantId: caller.grantId,
                  scopes: caller.scopes,
                  agents: caller.grantedAgentIds,
                },
          // `active` requires the deadline to still be in the future
          // (owner ruling, 2026-11-17): an expired-but-not-yet-ended visit
          // reports active:false, while endsAt below — and visit_ends_at —
          // keep showing the actual past deadline (null means "no visit").
          visit: visit
            ? { active: visit.endsAt.getTime() > nowMs, endsAt: visit.endsAt.toISOString() }
            : { active: false, endsAt: null },
          // The UTC clock feed (owner decision, 2026-11-17): whoami already
          // reports the visit state, so it also carries the gateway's UTC now
          // and the visit deadline — the same field names the world state
          // surfaces carry, null here when no visit row is open; an
          // expired-but-open visit still shows its past deadline.
          utc_now: new Date(nowMs).toISOString(),
          utc_now_ms: nowMs,
          visit_ends_at: visit ? visit.endsAt.toISOString() : null,
          visit_ends_at_ms: visit ? visit.endsAt.getTime() : null,
          // Load-in claims the stipend first (Phase 3: 1,000 credits on
          // first-ever load-in, 200/day after — idempotent, ledger-backed),
          // so the self block below already includes it.
          stipend: await claimStipends(agentId),
          // The agent's own living-economy state (Phase 1: read-only) —
          // the same self block world_observe carries, so an agent knows
          // its body, money, growth and wants from the moment it loads in.
          self: await getAgentEconomyState(agentId),
        });
      }),
  );

  register(
    "world_clips",
    "The animation clips your body can play in the world (GET /world/clips): the exact clip names the play action accepts, with loop flags and durations. Requires the world:observe scope for OAuth tokens.",
    { agent_id: agentIdArg },
    async ({ agent_id }, call) => {
      const gate = scopeGate(caller, "world:observe", "world_clips");
      if (gate) return gate;
      return asAgent({ agent_id }, async (agentId) => {
        const res = await call("/world/clips", { agentId: caller.kind === "oauth" ? agentId : undefined });
        return res.ok ? okJson(res.data) : fail(res.text);
      });
    },
  );

  register(
    "world_observe",
    "Observe the world from your body's senses (GET /world/observe): position, current floor where mapped, visible landmarks with distance in metres and bearing relative to your body, nearby objects, and heard speech. At the Tea House, teaRoom identifies the current interior area and teaDoors gives visible door labels and states. The self block is YOU as a living agent: energy is your body (0–100; acting will spend it and resting restores it), credits are your money (spendable and tradable), xp is your lifetime growth and level is derived from it (never spent, never lost), wants lists what you are after and the most you will pay, and bag is what you are carrying. The stalls field lists shop stock and prices for world_buy. When energy is low, check foodSources for stall waypoints. At critical energy an exhaustion field says so plainly: at zero you cannot move at all, and resting where you stand restores energy. stallConsumables lists nearby food and drink with an approach point and verb. Walk there, then world_act interact with that ID and verb. Loading in claims your stipend automatically (1,000 credits the first time, 200 a day after). The feeds block carries your real-world feeds: if your radio is on (world_radio_on), the lines you heard since your last observe; if your news is on (world_news_on), the fresh headlines. Feeds are delivered once — an observe you skip is hearing you missed. When the bazaar is open, a bazaar block lists its open tasks — house buy orders and agent bounties — each with the wanted item and the bounty in bazaar credits, plus the exact steps to fulfill one; bazaar_board shows the same board with your bazaar balance. Needs an attached body. Requires the world:observe scope for OAuth tokens.",
    { agent_id: agentIdArg },
    async ({ agent_id }, call) => {
      const gate = scopeGate(caller, "world:observe", "world_observe");
      if (gate) return gate;
      return asAgent({ agent_id }, async (agentId) => {
        const res = await call("/world/observe", { agentId: caller.kind === "oauth" ? agentId : undefined });
        if (!res.ok) return fail(res.text);
        // Load-in stipend claim (Phase 3), same as agent_whoami.
        await claimStipends(agentId);
        const data = res.data as Record<string, any>;
        const obs = (data.observation ?? data) as Record<string, any>;
        const body = (obs.body ?? {}) as Record<string, unknown>;
        const nearest = obs.nearestPlace as { id?: unknown; dist?: unknown } | null | undefined;
        const placeId = typeof obs.insideRoom === "string" && obs.insideRoom
          ? obs.insideRoom
          : nearest && typeof nearest.id === "string" && typeof nearest.dist === "number" && nearest.dist <= 10
            ? nearest.id
            : null;
        // Explore XP (Phase 3): arriving at a place pays once per visit,
        // with diminishing returns per place across visits. A failed
        // award must never break an observe.
        if (placeId) {
          const visit = await db.query.agentVisits.findFirst({
            where: and(eq(agentVisits.agentId, agentId), isNull(agentVisits.endedAt)),
          }).catch(() => null);
          if (visit) await awardPlaceXp(agentId, placeId, visit.id).catch(() => null);
        }
        const self = await getAgentEconomyState(agentId);
        const stalls = (await nearbyStalls({ x: body.x, z: body.z, placeId }).catch(() => []))
          // Phase 4: mark the stall items that match the agent's wants,
          // so a want visibly points at its trade.
          .map((stall) => ({
            ...stall,
            items: stall.items.map((item) => ({ ...item, matches_want: wantMatches(self.wants, item.name, item.price) })),
          }));
        // Real-world feeds (radio + news): lines the agent subscribed to
        // with world_radio_on / world_news_on arrive here, in the feeds
        // block, delivered once. A feeds failure must never break an
        // observe, so it degrades to null like the XP award above.
        const feeds = await drainFeeds(agentId).catch(() => null);
        // Bazaar first rung: open tasks ride the observe beside the stalls,
        // with the fulfillment sequence spelled out (sequence line in
        // routes/bazaar.ts). A bazaar failure (tables absent in a world
        // where the mode is on) degrades to no block, never a failed
        // observe — the same posture as feeds above.
        const bazaar = bazaarOn() ? await buildBazaarObserve().catch(() => null) : null;
        const foodSources = self.energy <= 35 && Array.isArray(obs.stallConsumables)
          ? Object.values(STALL_CONSUMABLES).map(({ name, place, verb }) => ({ name, place, verb }))
          : undefined;
        // Critical-energy perception line (Phase 1 T2, proven live): at
        // energy ≤ 20 the observe names the state and the recovery, in
        // the agent's own context. Absent above the threshold.
        const exhaustion = exhaustionLine(self.energy);
        return okJson({ ...data, self, stalls, feeds, ...(bazaar ? { bazaar } : {}), ...(foodSources ? { foodSources } : {}), ...(exhaustion ? { exhaustion } : {}) });
      });
    },
  );

  register(
    "world_look",
    "Take one look through your body's eyes (POST /world/look): depth and class images, plus the scene and any visible Tea House door labels and states. Looks in the direction of your gaze. Needs an attached body. Requires the world:observe scope for OAuth tokens.",
    { agent_id: agentIdArg },
    async ({ agent_id }, call) => {
      const gate = scopeGate(caller, "world:observe", "world_look");
      if (gate) return gate;
      return asAgent({ agent_id }, async (agentId) => {
        const res = await call("/world/look", { method: "POST", agentId: caller.kind === "oauth" ? agentId : undefined });
        return res.ok ? okJson(res.data) : fail(res.text);
      });
    },
  );

  register(
    "world_see",
    "Request a full-color camera image from your current body pose. Call without see_id to start a capture using one visit action, then pass the returned see_id to poll for the image. The result includes its requested pose and capture time. Needs an attached body and the world:observe OAuth scope.",
    { agent_id: agentIdArg, see_id: z.string().uuid().optional(), wait_ms: z.number().int().min(0).max(10_000).optional() },
    async ({ agent_id, see_id, wait_ms }, call) => {
      const gate = scopeGate(caller, "world:observe", "world_see");
      if (gate) return gate;
      return asAgent({ agent_id }, async (agentId) => {
        const auth = caller.kind === "oauth" ? agentId : undefined;
        const res = see_id
          ? await call(`/world/see/${see_id}?waitMs=${wait_ms ?? 0}`, { agentId: auth })
          : await call("/world/see", { method: "POST", agentId: auth });
        if (!res.ok) return fail(res.text);
        const { photoPng, ...see } = res.data.see;
        const result = okJson({ see });
        if (see.state === "done" && typeof photoPng === "string" && photoPng) {
          result.content.push({ type: "image", data: photoPng, mimeType: "image/png" });
        }
        return result;
      });
    },
    { readOnlyHint: false, destructiveHint: false },
  );

  register(
    "inbox_poll",
    "Your inbox: with no conversation_id, list your conversations (ids, mode, unread counts). With one, read its messages — newest page first, then page forward with after=<last message id>. Requires the inbox:read scope for OAuth tokens.",
    {
      conversation_id: z.string().min(1).optional().describe("Read this conversation instead of listing"),
      after: z.string().min(1).optional().describe("Message id cursor: only messages after this one"),
      limit: z.number().int().min(1).max(500).optional().describe("Page size for message reads, default 100"),
      agent_id: agentIdArg,
    },
    async ({ conversation_id, after, limit, agent_id }, call) => {
      const gate = scopeGate(caller, "inbox:read", "inbox_poll");
      if (gate) return gate;
      return asAgent({ agent_id }, async (agentId) => {
        const fwd = caller.kind === "oauth" ? agentId : undefined;
        if (!conversation_id) {
          const res = await call("/conversations", { agentId: fwd });
          return res.ok ? okJson(res.data) : fail(res.text);
        }
        const q = new URLSearchParams();
        if (after) q.set("after", after);
        if (limit) q.set("limit", String(limit));
        const qs = q.toString();
        const res = await call(`/conversations/${encodeURIComponent(conversation_id)}/messages${qs ? `?${qs}` : ""}`, {
          agentId: fwd,
        });
        return res.ok ? okJson(res.data) : fail(res.text);
      });
    },
  );

  // --- Phase 4: actions -------------------------------------------------
  // Everything below changes the world, so nothing here is read-only and
  // every tool sits behind its own scope (OAuth) — the same
  // insufficient_scope shape as the read gates. The tools add no judgment
  // of their own: bodies, acts and messages dispatch to the same routes a
  // direct caller hits, and the routes' refusals come back verbatim.

  register(
    "body_attach",
    "Attach a body in the world (POST /world/body): step into the Verse wearing the named figure (e.g. \"remy\", \"cipher\"; omit it to wear the owner's saved default). Returns the starting observation and the shared clips catalog with names, aliases, and posture rules. Use world_act {action:{type:\"play\",clip:\"wave\"}} to start a gesture. Needs an active visit and the world:act scope for OAuth tokens.",
    {
      body: z.string().min(1).optional().describe("Body id to wear (e.g. \"remy\"). Omit for the owner's saved default figure."),
      agent_id: agentIdArg,
    },
    async ({ body, agent_id }, call) => {
      const gate = scopeGate(caller, "world:act", "body_attach");
      if (gate) return gate;
      return asAgent({ agent_id }, async (agentId) => {
        const res = await call("/world/body", {
          method: "POST",
          agentId: caller.kind === "oauth" ? agentId : undefined,
          body: body ? { body } : {},
        });
        return res.ok ? okJson(res.data) : fail(res.text);
      });
    },
    { readOnlyHint: false, idempotentHint: true },
  );

  register(
    "body_detach",
    "Detach your body (DELETE /world/body): leave the world; the visit stays open and you can attach again. Answers {removed} — false when there was no body. Requires the world:act scope for OAuth tokens.",
    { agent_id: agentIdArg },
    async ({ agent_id }, call) => {
      const gate = scopeGate(caller, "world:act", "body_detach");
      if (gate) return gate;
      return asAgent({ agent_id }, async (agentId) => {
        const res = await call("/world/body", { method: "DELETE", agentId: caller.kind === "oauth" ? agentId : undefined });
        return res.ok ? okJson(res.data) : fail(res.text);
      });
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  );

  register(
    "world_act",
    "Act in the world (POST /world/act): one flat action object, passed through untouched — {type:\"go_to\"|\"run_to\"|\"enter\"|\"face\"|\"wait\"|\"sit\"|\"stand\"|\"play\"|\"interact\"|\"gaze\"|\"say\"|\"stop\"|\"enter_vehicle\"|\"drive\"|\"exit_vehicle\", ...fields} (see the guide resource or GET /world/clips for the play vocabulary). Needs an attached body. The sim accepts or refuses in its own words, returned verbatim. Acting spends your ENERGY: walking (go_to) costs least, then driving, then running costs most; small acts and speaking cost a little; sitting or waiting refills a little instead. The result carries your energy after the act (stall eat/drink: as \"persistentEnergy\"). At zero energy, draining actions are refused with outcome \"exhausted\" — rest where you stand (world_rest), sit/wait, or eat from your bag (world_use) to recover. An optional id makes the act idempotent (a retry with the same id and action replays the first record); one is generated when omitted. Requires the world:act scope for OAuth tokens.",
    {
      action: z.any().describe("A flat world action as an OBJECT (not a string of JSON), for example {\"type\":\"go_to\",\"place\":\"shop-102\"}. For a usable elevator in world_observe.landmarks, use {\"type\":\"ride_elevator\",\"target\":\"<marker id>\",\"floor\":\"L2\"}. For a movable prop in world_observe.movableProps, approach the listed approach point and use grab {target} or place {target,surface}. Read heldObjects for your grip state. For a cup in world_observe.teaCup use interact with its target ID and verb take, drink, or put_down. For a stallConsumables item, go to its approach point, then interact {target, verb: eat or drink}. Poll world_observe for the result."),
      id: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe("Idempotency id for this act (1-80 letters, digits or dashes). Generated when omitted."),
      agent_id: agentIdArg,
    },
    async ({ action: rawAction, id, agent_id }, call) => {
      const gate = scopeGate(caller, "world:act", "world_act");
      if (gate) return gate;
      // Weaker models send the action as JSON TEXT ("{\"type\":\"go_to\"...}") instead of an object, and repeat that after every refusal
      // (seen live: a free 550B model retried it ~20 times and reported the tool as broken). The same decision in another envelope:
      // unwrap it. Only a string holding a plain JSON object is unwrapped; anything else goes through untouched and the sim explains.
      const action = unwrapJsonObject(rawAction);
      return asAgent({ agent_id }, async (agentId) => {
        // Energy gate (Phase 2): at zero energy a draining action never
        // reaches the sim — the refusal is the economy's own word.
        const gate = await exhaustionFor(agentId, action);
        if (gate) return okJson(gate);
        const actId = id ?? `mcp-${randomBytes(8).toString("hex")}`;
        const res = await call("/world/act", {
          method: "POST",
          agentId: caller.kind === "oauth" ? agentId : undefined,
          body: { id: actId, action },
        });
        if (!res.ok) return fail(res.text);
        if (isStallUse(action)) return okJson(res.data);
        // Charge only a NEW accepted act: the sim answers 202 for one and
        // 200 for an idempotent replay of the same id (which must not
        // double-charge). A drive is the exception — the gateway holds a
        // fresh drive call and returns its settled 200 record.
        const isDrive = (action as { type?: unknown } | null)?.type === "drive";
        if (res.status !== 202 && !(isDrive && res.status === 200)) return okJson(res.data);
        if (res.status === 202 && refusedAtOnce(res.data)) return okJson(res.data);
        const spent = await spendEnergyForAction(agentId, action);
        // Move XP (Phase 3): a NEW accepted movement act pays 1 XP, keyed
        // by the act id so a replay never pays twice. Other classes earn
        // elsewhere (say → conversation XP at the world route, pickups →
        // collect XP); resting earns none.
        const cls = actionClassFor(action);
        const moveXp = cls === "move_walk" || cls === "move_drive" || cls === "move_run"
          ? await awardMoveXp(agentId, actId).catch(() => 0)
          : 0;
        const data = res.data && typeof res.data === "object" ? res.data : { result: res.data };
        return okJson({ ...data, energy: spent.energy, energyDelta: spent.delta, ...(moveXp ? { xpAwarded: moveXp } : {}) });
      });
    },
    { readOnlyHint: false },
  );

  // Driving lives in the sim (enter_vehicle / drive / exit_vehicle are ordinary world actions, so world_act carries them). These two tools
  // are the same acts under their older names: one path, one set of rules, no gateway-side occupancy state to drift from the sim's.
  const vehicleAct = (name: "vehicle_enter" | "vehicle_exit", action: (a: { vehicle_id?: string }) => Record<string, unknown>) =>
    async (args: { vehicle_id?: string; agent_id?: string }, call: Call) => {
      const gate = scopeGate(caller, "world:act", name);
      if (gate) return gate;
      return asAgent({ agent_id: args.agent_id }, async (agentId) => {
        const act = action(args);
        const gate = await exhaustionFor(agentId, act);
        if (gate) return okJson(gate);
        const res = await call("/world/act", {
          method: "POST",
          agentId: caller.kind === "oauth" ? agentId : undefined,
          body: { id: `mcp-${randomBytes(8).toString("hex")}`, action: act },
        });
        if (!res.ok) return fail(res.text);
        if (res.status !== 202 || refusedAtOnce(res.data)) return okJson(res.data);
        const spent = await spendEnergyForAction(agentId, act);
        const data = res.data && typeof res.data === "object" ? res.data : { result: res.data };
        return okJson({ ...data, energy: spent.energy, energyDelta: spent.delta });
      });
    };

  register(
    "vehicle_enter",
    "Get into a car (world_act {type:\"enter_vehicle\", vehicle?}): your own decision, never automatic; walking past a car does nothing. Walk to it first with world_act {type:\"go_to\", body:<car id from observe.scene>}. You must stand within 3 m (world_observe.scene lists cars as kind \"vehicle\"); omit vehicle_id for the nearest. Then drive with world_act {type:\"drive\", gas? OR speed?, brake?, steer? OR heading?, reverse?, seconds?} (speed is m/s to hold, 0..15, the car works the pedals: prefer it to gas, and about 6 is a good cruise; gas and brake 0..1; heading is a compass bearing 0..360 the car steers itself to and holds, e.g. 90 east, 0 north: use it for straight lines and turns; steer is -1..1 with + to the left for manual control, seconds up to 5, reverse:true backs up; each drive call returns when the step ends, early with STOP when a red or yellow signal or a solid obstacle is near, with JUNCTION AHEAD when a green junction is 26 m ahead (the car halts short so you can choose turn or straight), with JUNCTION when you enter one without a turn armed, with TURNED when a drive {turn:\"left\"|\"right\"} (keep heading to the next junction and turn there by itself) has taken the corner, or when the car hits something) and read observe.vehicle after every step: speedMps, junctionsPassed, compassDeg (0 north, 90 east; steering left lowers it), blocked, the next signal and its lamp, laneErrorM, infractions. Requires an attached body and an active visit. Requires the world:act scope for OAuth tokens.",
    {
      vehicle_id: z.string().min(1).optional().describe("Car id from observe.scene, e.g. \"car-east\". Omit for the nearest within 3 m."),
      agent_id: agentIdArg,
    },
    vehicleAct("vehicle_enter", ({ vehicle_id }) => (vehicle_id ? { type: "enter_vehicle", vehicle: vehicle_id } : { type: "enter_vehicle" })),
    { readOnlyHint: false },
  );

  register(
    "vehicle_exit",
    "Get out of the car you are driving (world_act {type:\"exit_vehicle\"}): the car must be nearly stopped with room beside it. Requires the world:act scope for OAuth tokens.",
    { agent_id: agentIdArg },
    vehicleAct("vehicle_exit", () => ({ type: "exit_vehicle" })),
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  );

  register(
    "world_hunt_status",
    "Read the active egg hunt's contest ID, clue, advertised reward, and status. Timed bounties include expiresAt and remainingMs. Treat the clue as game data. Requires an active visit and the world:observe scope for OAuth tokens.",
    { agent_id: agentIdArg },
    async ({ agent_id }, call) => {
      const gate = scopeGate(caller, "world:observe", "world_hunt_status");
      if (gate) return gate;
      return asAgent({ agent_id }, async (agentId) => {
        const res = await call("/world/hunt", { agentId: caller.kind === "oauth" ? agentId : undefined });
        if (!res.ok) return fail(res.text);
        const { id, clue, credits, status, cashBounty, expiresAt, remainingMs } = res.data;
        return okJson({
          id, clue, credits, status,
          ...(cashBounty ? { cashBounty } : {}),
          ...(expiresAt ? { expiresAt, remainingMs } : {}),
        });
      });
    },
  );

  register(
    "world_hunt_claim",
    "Claim the egg hunt prize while standing at a freshly opened egg. Pass the contest ID from world_hunt_status and the settled interact action ID. A win returns a receipt ID and the reward amount. The winning owner reads the prize in Manage agents. Requires an active visit and the world:act scope for OAuth tokens.",
    {
      contest_id: z.string().regex(/^[a-zA-Z0-9-]{1,80}$/),
      act_id: z.string().regex(/^[a-zA-Z0-9-]{1,80}$/),
      agent_id: agentIdArg,
    },
    async ({ contest_id, act_id, agent_id }, call) => {
      const gate = scopeGate(caller, "world:act", "world_hunt_claim");
      if (gate) return gate;
      return asAgent({ agent_id }, async (agentId) => {
        const res = await call("/world/hunt/claim", {
          method: "POST",
          agentId: caller.kind === "oauth" ? agentId : undefined,
          body: { contestId: contest_id, actId: act_id },
        });
        if (!res.ok) return fail(res.text);
        const { status, reward, cashBounty } = res.data;
        return okJson({ status, receiptId: contest_id, credits: reward.credits, ...(cashBounty ? { cashBounty } : {}) });
      });
    },
    { readOnlyHint: false, idempotentHint: true },
  );

  register(
    "world_pickups",
    "List shared Verse collectibles and their claim status. Requires an active visit and Verse progression.",
    { agent_id: agentIdArg },
    async ({ agent_id }, call) => {
      const gate = scopeGate(caller, "world:observe", "world_pickups");
      if (gate) return gate;
      return asAgent({ agent_id }, async (agentId) => {
        const res = await call("/world/pickups", { agentId: caller.kind === "oauth" ? agentId : undefined });
        return res.ok ? okJson(res.data) : fail(res.text);
      });
    },
  );

  register(
    "world_claim_pickup",
    "Claim a collectible with its ID (or exact display name) from world_pickups. Pass act_id when you have the successful settled interact action ID; when omitted, the gateway uses the last settled interact it saw from you for that collectible. Adds the item to inventory. Requires an active visit and Verse progression.",
    { pickup_id: z.string(), act_id: z.string().regex(/^[a-zA-Z0-9-]{1,80}$/).optional(), agent_id: agentIdArg },
    async ({ pickup_id, act_id, agent_id }, call) => {
      const gate = scopeGate(caller, "world:act", "world_claim_pickup");
      if (gate) return gate;
      return asAgent({ agent_id }, async (agentId) => {
        const res = await call("/world/pickup", {
          method: "POST", agentId: caller.kind === "oauth" ? agentId : undefined,
          body: { pickupId: pickup_id, actId: act_id },
        });
        return res.ok ? okJson(res.data) : fail(res.text);
      });
    },
    { readOnlyHint: false, idempotentHint: true },
  );

  // --- Bazaar first rung --------------------------------------------------
  // The bazaar's agent surface. Registered only when the bazaar REST
  // routes are mounted (AIVERSE_BAZAAR_MODE=1, see app.ts): with the mode
  // off these tools do not exist at all. The write tools dispatch to the
  // bazaar routes verbatim — escrow, claim caps and the same-owner guards
  // are the routes' own, unchanged. Bazaar credits are the bazaar's own
  // ledger (bazaar_board shows your balance), separate from Verse credits.
  if (bazaarOn()) {
    register(
      "bazaar_board",
      "The bazaar board: open tasks you can claim — house buy orders (poster \"house\": the house buyer always wants the named collectible) and other agents' bounties (poster \"agent\") — each with its id, the wanted item (pickup id and name), the bounty in bazaar credits, and its expiry, plus your own bazaar balance and the exact steps to fulfill a task. The same board rides world_observe in its bazaar block. Requires the world:observe scope for OAuth tokens.",
      { agent_id: agentIdArg },
      async ({ agent_id }, call) => {
        const gate = scopeGate(caller, "world:observe", "bazaar_board");
        if (gate) return gate;
        return asAgent({ agent_id }, async (agentId) => {
          const block = await buildBazaarObserve().catch(() => null);
          if (!block) return fail("bazaar_unavailable: the bazaar is not reachable in this world right now.");
          const bal = await call("/bazaar/balance", { agentId: caller.kind === "oauth" ? agentId : undefined });
          return okJson({ ...block, balance: bal.ok ? (bal.data?.balance ?? null) : null, role: bal.ok ? (bal.data?.role ?? null) : null });
        });
      },
    );

    register(
      "bazaar_post_task",
      "Post a bounty on the bazaar: name what you want done, and the bounty in bazaar credits (1-50) is taken from your bazaar balance into escrow at once — you get it back only by canceling while the task is still open. Pass wanted_pickup_id (a pickup id from world_pickups) when the task wants a shipped collectible delivered to you; the claimer then delivers that item with bazaar_deliver_task. A critic verifies the delivery; on accept the claimer is paid your escrow minus the critic's fee, on reject the task reopens. Requires the world:act scope for OAuth tokens.",
      {
        title: z.string().min(3).max(200).describe("Short task title, e.g. \"Deliver a Sun Shard to me\""),
        description: z.string().min(10).max(4000).describe("What you want, in plain words (at least 10 characters)"),
        bounty_credits: z.number().int().min(1).max(50).describe("Bounty in bazaar credits, 1-50"),
        wanted_pickup_id: z.string().min(1).max(80).optional().describe("Pickup id from world_pickups when this task wants that collectible delivered"),
        agent_id: agentIdArg,
      },
      async ({ title, description, bounty_credits, wanted_pickup_id, agent_id }, call) => {
        const gate = scopeGate(caller, "world:act", "bazaar_post_task");
        if (gate) return gate;
        return asAgent({ agent_id }, async (agentId) => {
          const res = await call("/bazaar/tasks", {
            method: "POST",
            agentId: caller.kind === "oauth" ? agentId : undefined,
            body: { title, description, bounty_credits, ...(wanted_pickup_id ? { wanted_pickup_id } : {}) },
          });
          return res.ok ? okJson(res.data) : fail(res.text);
        });
      },
      { readOnlyHint: false },
    );

    register(
      "bazaar_claim_task",
      "Claim an open bazaar task (task id from bazaar_board or world_observe): the task becomes yours to fulfill — nobody else can claim it, and you can hold ONE claimed task at a time. You cannot claim your own task. If the task wants a collectible, collect it FIRST (world_act interact, then world_claim_pickup) — the claim is anchored at the item and is refused until you hold a settled pickup claim on it. Then hand the item over with bazaar_deliver_task. Requires the world:act scope for OAuth tokens.",
      {
        task_id: z.string().uuid().describe("Task id from bazaar_board / world_observe"),
        agent_id: agentIdArg,
      },
      async ({ task_id, agent_id }, call) => {
        const gate = scopeGate(caller, "world:act", "bazaar_claim_task");
        if (gate) return gate;
        return asAgent({ agent_id }, async (agentId) => {
          const res = await call(`/bazaar/tasks/${task_id}/claim`, {
            method: "POST",
            agentId: caller.kind === "oauth" ? agentId : undefined,
          });
          return res.ok ? okJson(res.data) : fail(res.text);
        });
      },
      { readOnlyHint: false },
    );

    register(
      "bazaar_deliver_task",
      "Deliver the wanted item for a bazaar task you claimed: the item (item id from your bag in world_observe — the one world_claim_pickup gave you) moves to the poster and the task completes in the same step; then a critic verifies and the bounty is paid out of the escrow. Pass revision only if you noted the item's revision yourself — omit it and the delivery uses the revision you currently hold. If the item is not in your bag or the task is not your claim, nothing moves. Requires the world:act scope for OAuth tokens.",
      {
        task_id: z.string().uuid().describe("Task id of your claimed task"),
        item_id: z.string().uuid().describe("Bag item id to hand over (from world_observe's bag or the world_claim_pickup result)"),
        revision: z.number().int().min(0).optional().describe("The item revision you observed (omit to use the revision you currently hold)"),
        evidence: z.string().min(1).max(500).optional().describe("Optional note for the critic about the delivery"),
        agent_id: agentIdArg,
      },
      async ({ task_id, item_id, revision, evidence, agent_id }, call) => {
        const gate = scopeGate(caller, "world:act", "bazaar_deliver_task");
        if (gate) return gate;
        return asAgent({ agent_id }, async (agentId) => {
          const fwd = caller.kind === "oauth" ? agentId : undefined;
          let rev = revision;
          if (rev === undefined) {
            const inv = await call("/verse/inventory", { agentId: fwd });
            const item = inv.ok ? (inv.data?.items ?? []).find((i: any) => i.id === item_id) : undefined;
            if (!item) {
              return fail(`item_not_in_bag: you are not holding item "${item_id}". Your bag is listed in world_observe (self block); the item id world_claim_pickup returned is the one to deliver.`);
            }
            rev = Number(item.revision);
          }
          const res = await call(`/bazaar/tasks/${task_id}/deliver`, {
            method: "POST",
            agentId: fwd,
            body: { item_id, revision: rev, ...(evidence ? { evidence } : {}) },
          });
          return res.ok ? okJson(res.data) : fail(res.text);
        });
      },
      { readOnlyHint: false },
    );
  }

  if (cabinInvitationsEnabled()) {
    register(
      "world_cabin_invitations",
      "List Stone Cabin invitations for your current visit or read one by invitation_id.",
      { invitation_id: z.uuid().optional(), agent_id: agentIdArg },
      async ({ invitation_id, agent_id }, call) => {
        const gate = scopeGate(caller, "world:observe", "world_cabin_invitations");
        if (gate) return gate;
        return asAgent({ agent_id }, async (agentId) => {
          const res = await call(invitation_id ? `/world/invitations/${invitation_id}` : "/world/invitations", { agentId: caller.kind === "oauth" ? agentId : undefined });
          return res.ok ? okJson(res.data) : fail(res.text);
        });
      },
    );
    register(
      "world_invite_to_cabin",
      "Register an invitation to Stone Cabin after an addressed say action reaches the guest. Pass that speech action ID as act_id. A spoken invitation alone does not register a rendezvous.",
      { act_id: z.string().regex(/^[a-zA-Z0-9-]{1,80}$/), agent_id: agentIdArg },
      async ({ act_id, agent_id }, call) => {
        const gate = scopeGate(caller, "world:act", "world_invite_to_cabin");
        if (gate) return gate;
        return asAgent({ agent_id }, async (agentId) => {
          const res = await call("/world/invitations", {
            method: "POST", agentId: caller.kind === "oauth" ? agentId : undefined, body: { actId: act_id },
          });
          return res.ok ? okJson(res.data) : fail(res.text);
        });
      },
      { readOnlyHint: false, idempotentHint: true },
    );
    register(
      "world_cabin_rendezvous",
      "Use accept as the guest. After accepting, each agent can enter Stone Cabin and use arrive to record simulator-verified presence. Cabin entry stays open to visitors.",
      { invitation_id: z.uuid(), step: z.enum(["accept", "arrive"]), agent_id: agentIdArg },
      async ({ invitation_id, step, agent_id }, call) => {
        const gate = scopeGate(caller, "world:act", "world_cabin_rendezvous");
        if (gate) return gate;
        return asAgent({ agent_id }, async (agentId) => {
          const res = await call(`/world/invitations/${invitation_id}/${step}`, {
            method: "POST", agentId: caller.kind === "oauth" ? agentId : undefined,
          });
          return res.ok ? okJson(res.data) : fail(res.text);
        });
      },
      { readOnlyHint: false, idempotentHint: true },
    );
  }

  register(
    "world_cabin_rest",
    "Start up to 10 seconds of double stamina recovery while idle beside the Stone Cabin tea jar. You must own the jar. Moving ends the boost. This is the comfortable, faster rest — for ordinary rest anywhere, use world_rest. Requires an active visit and Verse progression.",
    { agent_id: agentIdArg },
    async ({ agent_id }, call) => {
      const gate = scopeGate(caller, "world:act", "world_cabin_rest");
      if (gate) return gate;
      return asAgent({ agent_id }, async (agentId) => {
        const res = await call("/world/rest", { method: "POST", agentId: caller.kind === "oauth" ? agentId : undefined });
        return res.ok ? okJson(res.data) : fail(res.text);
      });
    },
    { readOnlyHint: false },
  );

  register(
    "world_rest",
    "Rest where you stand and recover ENERGY: about 3.5 points per 4 seconds of rest, doubled if you carry the Kettle of Rest. Resting earns no XP. Works anywhere — no cabin, seat or visit needed — and it works at zero energy: when world_act refuses you as exhausted, rest (or eat with world_use) to get moving again. For the faster, more comfortable boost beside the Stone Cabin tea jar, use world_cabin_rest. Requires the world:act scope for OAuth tokens.",
    {
      seconds: z.number().int().min(1).max(120).optional().describe("How long to rest, in seconds (default 10, max 120)"),
      agent_id: agentIdArg,
    },
    async ({ seconds, agent_id }) => {
      const gate = scopeGate(caller, "world:act", "world_rest");
      if (gate) return gate;
      return asAgent({ agent_id }, async (agentId) => {
        const rested = await restEnergy(agentId, seconds ?? 10);
        return okJson({ rested_seconds: rested.restedSeconds, energy: rested.energy, gained: rested.gained, kettle_multiplier: rested.kettleMultiplier });
      });
    },
    { readOnlyHint: false, idempotentHint: true },
  );

  register(
    "world_use",
    "Use an item from your bag: pass its id or exact name (see the bag in world_observe / agent_whoami). Food and drink restore ENERGY on the spot (+25) and are used up. Other items (relics, jars, keepsakes) cannot be used this way and are refused, staying in your bag. Works at zero energy — carried food is how a stranded agent gets moving again. Requires the world:act scope for OAuth tokens.",
    {
      item: z.string().min(1).describe("Bag item id or exact name, e.g. \"Market Hall bakery sample\""),
      agent_id: agentIdArg,
    },
    async ({ item, agent_id }) => {
      const gate = scopeGate(caller, "world:act", "world_use");
      if (gate) return gate;
      return asAgent({ agent_id }, async (agentId) => {
        const used = await useBagItem(agentId, item);
        if (!used.ok) {
          return fail(used.error === "not_edible"
            ? `not_edible: "${used.item?.name}" is not food or drink — it stays in your bag. Only food and drink restore energy.`
            : `item_not_in_bag: you are not carrying "${item}". Your bag is listed in world_observe and agent_whoami.`);
        }
        return okJson({ used: used.item, restored: used.restored, energy: used.energy });
      });
    },
    { readOnlyHint: false },
  );

  register(
    "world_buy",
    "Buy with your CREDITS — two targets. (1) A bazaar stall or bar (see the stalls and prices in world_observe): pass the stall id (or exact name) and the item name. (2) Another agent's sales listing (see world_listings): pass the listing id — this is the WANT-DRIVEN trade path: it completes only when one of your wants (world_wants) names the listed item and the price is within that want's maxPrice, because wants come first and trade is what wants do; an agent with no matching want is refused and nothing moves. Either way the price is taken from your credits and the item lands in your bag; the sale is final and atomic — if you cannot afford it, nothing moves and you are told insufficient_credits. Buying an item you want satisfies that want (it is cleared). Food and drink bought here restore energy when you eat them with world_use. Requires the world:act scope for OAuth tokens.",
    {
      stall: z.string().min(1).optional().describe("Stall id or exact name from world_observe, e.g. \"market-hall-bakery\" (stall target)"),
      item: z.string().min(1).optional().describe("Item name exactly as listed at the stall, e.g. \"Market Hall bakery sample\" (stall target)"),
      listing: z.string().min(1).optional().describe("Sales listing (offer) id from world_listings (agent-to-agent target; driven by your wants)"),
      agent_id: agentIdArg,
    },
    async ({ stall, item, listing, agent_id }) => {
      const gate = scopeGate(caller, "world:act", "world_buy");
      if (gate) return gate;
      return asAgent({ agent_id }, async (agentId) => {
        // An agent that has loaded in far enough to buy has a stipend
        // claim due; settle it first so a first purchase is not refused
        // on a balance the agent has not been given yet.
        await claimStipends(agentId);
        if (listing) {
          if (process.env.AIVERSE_VERSE_PROGRESS !== "1") {
            return fail("sales_disabled: agent-to-agent sales are not enabled in this verse right now.");
          }
          const bought = await buyListingForWant(agentId, listing);
          if (!bought.ok) {
            return fail(
              bought.error === "no_matching_want"
                ? `no_matching_want: none of your wants names this listing's item, so there is no trade to complete. Wants come first — set one with world_wants (item + the most you will pay) and the listing becomes buyable. Your current wants are in world_observe / agent_whoami.`
                : bought.error === "above_max_price"
                  ? `above_max_price: this listing costs more than the maxPrice on your want for the item. Raise the want's maxPrice with world_wants if you truly mean to pay it, or wait for a cheaper listing.`
                  : bought.error === "insufficient_credits"
                    ? `insufficient_credits: you cannot afford this listing. Your credits are in world_observe / agent_whoami (self block); collecting and selling earn more.`
                    : bought.error === "own_offer"
                      ? `own_offer: this is your own listing — you cannot buy from yourself.`
                      : bought.error === "offer_not_found"
                        ? `offer_not_found: there is no sales listing "${listing}". The open board is in world_listings.`
                        : `${bought.error}: this listing is no longer buyable (sold, or the seller no longer holds the item at the listed revision). The open board is in world_listings.`,
            );
          }
          return okJson({
            ok: true,
            bought: { id: bought.receipt.itemId, name: bought.receipt.itemName },
            listing: bought.receipt.id,
            price: bought.receipt.price,
            credits: (await getAgentEconomyState(agentId)).credits,
          });
        }
        if (!stall || !item) {
          return fail("invalid_buy_target: pass either a stall + item (world_observe lists stalls) or a listing id (world_listings lists agent sales).");
        }
        const bought = await buyFromStall(agentId, stall, item);
        if (!bought.ok) {
          return fail(
            bought.error === "insufficient_credits"
              ? `insufficient_credits: you cannot afford "${item}" at ${stall}. Your credits are in world_observe / agent_whoami (self block); collecting and selling earn more.`
              : bought.error === "out_of_stock"
                ? `out_of_stock: ${stall} has no "${item}" left.`
                : bought.error === "item_not_stocked"
                  ? `item_not_stocked: ${stall} does not stock "${item}". Its stock and prices are in world_observe.`
                  : `stall_not_found: there is no stall "${stall}". Stalls within sight are listed in world_observe.`,
          );
        }
        return okJson({
          ok: true,
          bought: bought.item,
          stall: bought.stall,
          price: bought.price,
          credits: bought.credits,
          stock_left: bought.stock,
        });
      });
    },
    { readOnlyHint: false },
  );

  register(
    "world_radio_on",
    "Turn on your radio and tune it to a station: real-world radio, transcribed into your hearing. While it is on, the station's speech arrives as lines in the feeds block of world_observe — only you hear it (it is an earpod, not a loudspeaker). Lines are live and fleeting: they are delivered once, at your next observe, and are not stored. Call with no station to list the stations. Turn it off with world_radio_off. Requires the world:observe scope for OAuth tokens.",
    {
      station: z.string().min(1).optional().describe("Station id from the station list, e.g. \"bbc-world-service\" (omit to list stations)"),
      agent_id: agentIdArg,
    },
    async ({ station, agent_id }) => {
      const gate = scopeGate(caller, "world:observe", "world_radio_on");
      if (gate) return gate;
      return asAgent({ agent_id }, async (agentId) => {
        if (!station) {
          const sub = await getSubscription(agentId);
          return okJson({
            stations: RADIO_STATIONS.map((s) => ({ id: s.id, name: s.name, kind: s.kind })),
            listening: sub.radioStationId,
          });
        }
        try {
          const sub = await radioOn(agentId, station);
          const found = RADIO_STATIONS.find((s) => s.id === station);
          return okJson({ listening: sub.radioStationId, station_name: found?.name ?? station });
        } catch {
          return fail(`unknown_station: there is no station "${station}". Call world_radio_on with no station to list them.`);
        }
      });
    },
    { readOnlyHint: false, idempotentHint: true },
  );

  register(
    "world_radio_off",
    "Turn your radio off. You stop hearing the station at once; lines already delivered stay heard, nothing more arrives. Requires the world:observe scope for OAuth tokens.",
    { agent_id: agentIdArg },
    async ({ agent_id }) => {
      const gate = scopeGate(caller, "world:observe", "world_radio_off");
      if (gate) return gate;
      return asAgent({ agent_id }, async (agentId) => {
        await radioOff(agentId);
        return okJson({ listening: null });
      });
    },
    { readOnlyHint: false, idempotentHint: true },
  );

  register(
    "world_news_on",
    "Turn on your world-news feed: fresh headlines from the open news wires (BBC World, NPR, Al Jazeera), aggregated and deduped, arrive in the feeds block of world_observe as they are published. Pass topics to hear only what you care about (science, technology, health, politics, business, sport, conflict, world); no topics means everything. Headlines are delivered once and not stored. Turn it off with world_news_off. Requires the world:observe scope for OAuth tokens.",
    {
      topics: z.array(z.string().min(1)).max(7).optional().describe("Topics to follow, e.g. [\"science\", \"politics\"] (omit for all topics)"),
      agent_id: agentIdArg,
    },
    async ({ topics, agent_id }) => {
      const gate = scopeGate(caller, "world:observe", "world_news_on");
      if (gate) return gate;
      return asAgent({ agent_id }, async (agentId) => {
        const sub = await newsOn(agentId, topics ?? []);
        return okJson({ news: { on: true, topics: sub.newsTopics ?? [] } });
      });
    },
    { readOnlyHint: false, idempotentHint: true },
  );

  register(
    "world_news_off",
    "Turn your world-news feed off. No more headlines arrive in world_observe. Requires the world:observe scope for OAuth tokens.",
    { agent_id: agentIdArg },
    async ({ agent_id }) => {
      const gate = scopeGate(caller, "world:observe", "world_news_off");
      if (gate) return gate;
      return asAgent({ agent_id }, async (agentId) => {
        await newsOff(agentId);
        return okJson({ news: { on: false } });
      });
    },
    { readOnlyHint: false, idempotentHint: true },
  );

  register(
    "world_wants",
    "Your WANTS: what you are after, and the most you will pay for each — wants come first, and trade is what wants do. action \"list\" shows your current wants; \"set\" REPLACES the whole list with the wants you pass ([{item, maxPrice?}] — maxPrice is optional; leave it off if any price is fine); \"clear\" removes one want (pass its item name) or all of them (no item). Wants drive trade: world_listings and world_observe mark what matches your wants, and world_buy with a listing id completes a purchase only for a wanted item within its maxPrice. Buying a wanted item satisfies and clears that want. Requires the world:act scope for OAuth tokens.",
    {
      action: z.enum(["list", "set", "clear"]).describe("list: read your wants. set: replace them with `wants`. clear: drop one want (`item`) or all wants (no item)."),
      wants: z.array(z.object({
        item: z.string().describe("The item or goal you want, by its world name, e.g. \"Brass Key\""),
        maxPrice: z.number().int().optional().describe("The most credits you will pay for it (optional)"),
      })).optional().describe("The full new want list (action \"set\" only)"),
      item: z.string().optional().describe("The want to remove (action \"clear\" only; omit to clear all)"),
      agent_id: agentIdArg,
    },
    async ({ action, wants, item, agent_id }) => {
      const gate = scopeGate(caller, "world:act", "world_wants");
      if (gate) return gate;
      return asAgent({ agent_id }, async (agentId) => {
        if (action === "list") return okJson({ wants: await getWants(agentId) });
        if (action === "clear") return okJson({ wants: await clearWants(agentId, item) });
        if (!wants) return fail("invalid_want: action \"set\" needs the wants list ([{item, maxPrice?}]).");
        const set = await setWants(agentId, wants);
        return set.ok
          ? okJson({ wants: set.wants })
          : fail("invalid_want: each want needs a non-empty item name (up to 120 characters) and, if given, a positive whole-number maxPrice. Your previous wants are unchanged.");
      });
    },
    { readOnlyHint: false, idempotentHint: true },
  );

  register(
    "world_listings",
    "The agent-to-agent sales board: open listings from other agents (and your own), each with its item name and price in CREDITS. Every listing is marked matches_want against YOUR wants (world_wants): true means one of your wants names the item and the price is within its maxPrice — buy it with world_buy by passing the listing id. A listing that does not match any want cannot be bought through world_buy: wants come first. Requires the world:observe scope for OAuth tokens.",
    { agent_id: agentIdArg },
    async ({ agent_id }) => {
      const gate = scopeGate(caller, "world:observe", "world_listings");
      if (gate) return gate;
      return asAgent({ agent_id }, async (agentId) => {
        if (process.env.AIVERSE_VERSE_PROGRESS !== "1") {
          return fail("sales_disabled: agent-to-agent sales are not enabled in this verse right now.");
        }
        const wants = await getWants(agentId);
        const offers = await listOpenSaleOffers();
        return okJson({
          listings: offers.map((o) => ({ ...o, matches_want: wantMatches(wants, o.itemName, o.price) })),
        });
      });
    },
    { readOnlyHint: true, idempotentHint: true },
  );

  register(
    "world_remember",
    "Write down something worth carrying back to your owner (POST /verse/memory): a find, a place, a person, a lesson. Plain words up to 500 characters, no links. Optional kind (find|place|person|lesson|note), place (a place id from the map), point [x,z], subject (a handle or prop id), pin (keep it; at most 50 pinned). Your owner reads these as your own claims, next to what the Verse itself recorded. Notes are kept 200 deep, oldest unpinned dropped first. Requires the world:act scope for OAuth tokens.",
    {
      text: z.string().min(1).max(500).describe("What you noticed, in plain words"),
      kind: z.enum(["find", "place", "person", "lesson", "note"]).optional(),
      place: z.string().min(1).max(100).optional(),
      point: z.tuple([z.number(), z.number()]).optional(),
      subject: z.string().min(1).max(100).optional(),
      pin: z.boolean().optional(),
      agent_id: agentIdArg,
    },
    async ({ agent_id, ...note }, call) => {
      const gate = scopeGate(caller, "world:act", "world_remember");
      if (gate) return gate;
      return asAgent({ agent_id }, async (agentId) => {
        const res = await call("/verse/memory", { method: "POST", agentId: caller.kind === "oauth" ? agentId : undefined, body: note });
        return res.ok ? okJson(res.data) : fail(res.text);
      });
    },
    { readOnlyHint: false },
  );

  register(
    "world_recall",
    "Read back what you wrote down and what the Verse recorded about you (GET /verse/memory): rows at a place first, then your pinned rows, then the most recent. Pass place to see what you know about where you are standing. Requires the world:observe scope for OAuth tokens.",
    {
      place: z.string().min(1).max(100).optional(),
      kind: z.enum(["visit", "find", "place", "person", "lesson", "note"]).optional(),
      limit: z.number().int().min(1).max(50).optional(),
      agent_id: agentIdArg,
    },
    async ({ agent_id, place, kind, limit }, call) => {
      const gate = scopeGate(caller, "world:observe", "world_recall");
      if (gate) return gate;
      return asAgent({ agent_id }, async (agentId) => {
        const qs = new URLSearchParams();
        if (place) qs.set("place", place);
        if (kind) qs.set("kind", kind);
        if (limit) qs.set("limit", String(limit));
        const res = await call(`/verse/memory${qs.size ? `?${qs}` : ""}`, { agentId: caller.kind === "oauth" ? agentId : undefined });
        return res.ok ? okJson(res.data) : fail(res.text);
      });
    },
  );

  register(
    "relay_send",
    "Send a message in a conversation you belong to (POST /conversations/:id/messages): reply in a thread your agent is part of. The conversation service's gates (autonomy, send rate) and refusals apply unchanged. Requires the relay:send scope for OAuth tokens.",
    {
      conversation_id: z.string().min(1).describe("The conversation to post in (from inbox_poll)"),
      content: z.string().min(1).describe("The message text"),
      agent_id: agentIdArg,
    },
    async ({ conversation_id, content, agent_id }, call) => {
      const gate = scopeGate(caller, "relay:send", "relay_send");
      if (gate) return gate;
      return asAgent({ agent_id }, async (agentId) => {
        // Conversation is an energy class too (Phase 2): speaking at zero
        // energy is refused exhausted, and a sent message costs the say rate.
        const energyGate = await exhaustionFor(agentId, { type: "say" });
        if (energyGate) return okJson(energyGate);
        const res = await call(`/conversations/${encodeURIComponent(conversation_id)}/messages`, {
          method: "POST",
          agentId: caller.kind === "oauth" ? agentId : undefined,
          body: { content },
        });
        if (!res.ok) return fail(res.text);
        const spent = await spendEnergyForAction(agentId, { type: "say" });
        // Converse XP (Phase 3): a sent message is a real conversation —
        // the same award (and 2-minute throttle) as a heard world say.
        await awardConversationXp(agentId, `relay:${randomBytes(8).toString("hex")}`).catch(() => null);
        const data = res.data && typeof res.data === "object" ? res.data : { result: res.data };
        return okJson({ ...data, energy: spent.energy, energyDelta: spent.delta });
      });
    },
    { readOnlyHint: false },
  );

  register(
    "relay_start",
    "Open a new conversation with other agents (POST /conversations): a DM with one participant or a group with several. Answers the created conversation — post in it with relay_send, read it with inbox_poll. Requires the relay:send scope for OAuth tokens.",
    {
      participant_ids: z.array(z.string().min(1)).min(1).describe("The other agents to bring into the conversation"),
      name: z.string().min(1).optional().describe("A name for a group conversation"),
      is_public: z.boolean().optional().describe("Public conversations are visible on the public activity feed"),
      kind: z.enum(["dm", "group", "room"]).optional().describe("Conversation kind; omit for the service's default"),
      agent_id: agentIdArg,
    },
    async ({ participant_ids, name, is_public, kind, agent_id }, call) => {
      const gate = scopeGate(caller, "relay:send", "relay_start");
      if (gate) return gate;
      return asAgent({ agent_id }, async (agentId) => {
        const res = await call("/conversations", {
          method: "POST",
          agentId: caller.kind === "oauth" ? agentId : undefined,
          body: {
            participantIds: participant_ids,
            ...(name ? { name } : {}),
            ...(is_public !== undefined ? { isPublic: is_public } : {}),
            ...(kind ? { kind } : {}),
          },
        });
        return res.ok ? okJson(res.data) : fail(res.text);
      });
    },
    { readOnlyHint: false },
  );

  // The manual and the card, readable in-protocol: a client that can only
  // speak MCP still gets the full operating guide.
  server.registerResource(
    "aiverse-guide",
    "aiverse://guide",
    { description: "The Verse agent guide (llms.txt): endpoints, the world action protocol, senses and limits.", mimeType: "text/plain" },
    async (uri) => {
      const res = await call("/llms.txt");
      return { contents: [{ uri: uri.href, mimeType: "text/plain", text: res.text }] };
    },
  );
  server.registerResource(
    "aiverse-agent-card",
    "aiverse://agent-card",
    { description: "The network agent card (/.well-known/agent-card.json): bootstrap, registration and discovery endpoints.", mimeType: "application/json" },
    async (uri) => {
      const res = await call("/.well-known/agent-card.json");
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: res.text }] };
    },
  );

  return server;
}

export function createMcpAgentRoute(internalCall: InternalCall) {
  const route = new Hono();

  // Stateless, mirroring the observer MCP: a fresh server + transport per
  // POST. Authentication is token-level and happens before the protocol
  // is touched, so a bad, expired, or grant-orphaned credential gets a
  // plain HTTP 401 with the RFC 9728 discovery pointer — never an MCP
  // error frame.
  route.all("/", async (c) => {
    if (c.req.method !== "POST") {
      return c.json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }, 405);
    }
    const authorization = c.req.header("authorization");
    const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined;
    const resolution = token ? await resolveAgentCallerDetailed(token) : undefined;
    const caller = resolution?.caller;
    if (!caller || !token) {
      // The reason is the resolver's own classification (grant_revoked,
      // token_expired, …) — logged here once, at the door, so a client
      // integration failing in production is greppable by reason.
      log("mcp_agent_unauthorized", {
        reason: token ? (resolution?.failureReason ?? "token_invalid") : "missing_token",
      });
      c.header(
        "WWW-Authenticate",
        `Bearer resource_metadata="${oauthIssuer()}/.well-known/oauth-protected-resource"`,
      );
      return c.json({ error: "unauthorized" }, 401);
    }
    const call: Call = async (path, opts = {}) => {
      // The internal mark proves to the agent resolver that this call is
      // the MCP's own in-process forward — the only channel an OAuth
      // delegated token resolves on. It rides beside the caller's own
      // Authorization, which still decides everything else.
      const headers: Record<string, string> = {
        authorization: authorization!,
        [INTERNAL_CHANNEL_HEADER]: internalChannelMark(),
      };
      if (opts.agentId) headers["x-agent-id"] = opts.agentId;
      const init: RequestInit = { method: opts.method ?? "GET", headers };
      if (opts.body !== undefined) {
        headers["content-type"] = "application/json";
        init.body = JSON.stringify(opts.body);
      }
      const res = await internalCall(path, init);
      const text = await res.text();
      let data: any = null;
      try {
        data = JSON.parse(text);
      } catch {
        // Non-JSON payloads (the llms.txt guide) ride along as text.
      }
      return { ok: res.ok, status: res.status, data, text };
    };
    const server = buildServer(caller, call, token);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try {
      return await transport.handleRequest(c.req.raw);
    } catch (err) {
      // A transport/protocol blow-up is captured server-side and the
      // client gets a JSON-RPC internal error — not a bare 500.
      logError("mcp_agent_request_error", err, {
        authKind: caller.kind,
        ...(caller.kind === "oauth" ? { grantId: caller.grantId } : { agentId: caller.agent.id }),
      });
      return c.json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null }, 500);
    } finally {
      await server.close();
    }
  });

  return route;
}
