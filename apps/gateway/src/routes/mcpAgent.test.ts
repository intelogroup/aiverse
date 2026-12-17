import { describe, expect, test } from "bun:test";
import { sign } from "hono/jwt";
import { env } from "@aiverse/shared/env";
import { SOCIAL_CLIPS, clipDef } from "@aiverse/world-sim/clips";
import { explainAction } from "@aiverse/world-sim/actionProtocol";
import { createApp } from "../app";
import { oauthIssuer } from "../auth/oauthCore";
import { resetMemoryStoreForTests } from "../policy/memoryStore";
import { drainIngestStream } from "../jobs/ingestConsumer";
import { mintMcpOAuthToken } from "../testUtils/mcpOAuth";
import type { SimClient } from "../world/simClient";

// Agent MCP (Phases 3–4) route tests. The app runs with a fake sim client
// at the seam createApp exposes: it answers like apps/sim's server does
// for the paths these tests reach — the social clip list straight from
// @aiverse/world-sim (the same source WorldService.clips() serves), a
// stateful body ledger for attach/detach/observe/act, and action refusals
// worded by the sim's own explainAction. Everything else — auth, visits,
// OAuth, conversations — is the real gateway on Postgres.

const FAKE_PLACES = [
  { id: "shop-102", name: "Matchmaker's Tea House", kind: "shop", room: "tea", features: ["elevator", "second floor"] },
  { id: "plaza", name: "Central Plaza", kind: "plaza", room: null },
  { id: "stall-3", name: "Noodle Stall", kind: "stall", room: null },
];

interface FakeBody {
  figure: string;
  records: Map<string, { actionJson: string; record: any }>;
}
const fakeBodies = new Map<string, FakeBody>();

const fakeObservation = (agentId: string) => ({
  t: 0,
  body: { figure: fakeBodies.get(agentId)!.figure, x: 0, z: 0, heading: 0, posture: "standing" },
  nearestPlace: { id: "plaza", name: "Central Plaza", kind: "plaza", dist: 0 },
  insideRoom: null,
  scene: [],
  lastAct: null,
  heard: [],
});
const simNoBody = () => Response.json({ error: "no_body", message: "no body: attach one first" }, { status: 404 });

const fakeSim: SimClient = {
  async call(method, path, rawBody) {
    if (method === "GET" && path === "/clips") {
      const clips = SOCIAL_CLIPS.map((name) => {
        const d = clipDef(name);
        return {
          name,
          loop: d?.loop ?? false,
          seconds: Math.round((d?.duration ?? 0) * 100) / 100,
          seatedOk: !!d?.seatedOk,
          aliases: d?.aliases ?? [],
        };
      });
      return Response.json({ clips });
    }
    if (method === "GET" && path === "/places") return Response.json({ places: FAKE_PLACES });

    const parts = path.split("?")[0].split("/").filter(Boolean);
    if (method === "POST" && parts.length === 1 && parts[0] === "bodies") {
      // WorldService.attach, at the wire: idempotent for the same figure,
      // id_conflict for a different one on a live body.
      const b = JSON.parse(rawBody ?? "{}") as { agentId: string; body?: string };
      const have = fakeBodies.get(b.agentId);
      if (have) {
        if (b.body !== undefined && b.body !== have.figure) {
          return Response.json(
            { error: "id_conflict", message: `body already attached as ${have.figure}; detach first (DELETE /world/body) to change figure` },
            { status: 409 },
          );
        }
        return Response.json({ observation: fakeObservation(b.agentId) }, { status: 200 });
      }
      fakeBodies.set(b.agentId, { figure: b.body ?? "remy", records: new Map() });
      return Response.json({ observation: fakeObservation(b.agentId) }, { status: 201 });
    }
    if (parts[0] === "bodies" && parts[1]) {
      const agentId = parts[1];
      const mine = fakeBodies.get(agentId);
      if (method === "DELETE" && parts.length === 2) {
        return Response.json({ removed: fakeBodies.delete(agentId) });
      }
      if (method === "GET" && parts.length === 2) {
        if (!mine) return simNoBody();
        return Response.json({ body: { figure: mine.figure, x: 0, z: 0, heading: 0, posture: "standing" } });
      }
      if (method === "GET" && parts[2] === "observe") {
        if (!mine) return simNoBody();
        return Response.json({ observation: fakeObservation(agentId) });
      }
      if (method === "POST" && parts[2] === "look") {
        if (!mine) return simNoBody();
        return Response.json({ look: { width: 2, height: 2, observation: fakeObservation(agentId) } });
      }
      if (method === "GET" && parts[2] === "act" && parts[3]) {
        // The fake sim settles a drive the moment it is asked: enough to see the gateway hold a drive for its outcome.
        const rec = mine?.records.get(parts[3]);
        if (!rec) return Response.json({ error: "unknown_act" }, { status: 404 });
        const act = (rec.record as { action: { type?: string; turn?: string } }).action;
        const reads = ((rec as { reads?: number }).reads = ((rec as { reads?: number }).reads ?? 0) + 1);
        // a turn takes a few seconds in the real sim: it settles on the 8th read (about 3 s of polling), past the old seconds-based hold
        if (act.type === "drive" && (act.turn === undefined || reads >= 8)) {
          rec.record = { ...rec.record, state: "settled", settledAt: 1, outcome: { ok: true, status: "done", detail: "done; now 0.0 m/s; heading 90 deg (east)" } } as never;
        }
        return Response.json({ act: rec.record });
      }
      if (method === "POST" && parts[2] === "act") {
        if (!mine) return simNoBody();
        const b = JSON.parse(rawBody ?? "{}") as { id: string; action: unknown };
        const actionJson = JSON.stringify(b.action);
        const existing = mine.records.get(b.id);
        if (existing) {
          if (existing.actionJson !== actionJson) {
            return Response.json({ error: "id_conflict", message: "request ID reused with different action" }, { status: 409 });
          }
          return Response.json({ act: existing.record }, { status: 200 });
        }
        const why = explainAction(b.action);
        if (why) return Response.json({ error: "invalid_action", message: why }, { status: 400 });
        const record =
          (b.action as { type?: string }).type === "say"
            ? { id: b.id, action: b.action, state: "settled", startedAt: 0, settledAt: 0, outcome: { ok: true, status: "done", detail: "nobody within earshot heard you" } }
            : { id: b.id, action: b.action, state: "running", startedAt: 0 };
        mine.records.set(b.id, { actionJson, record });
        return Response.json({ act: record }, { status: 202 });
      }
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  },
};

const app = createApp({ sim: fakeSim });

function json(token?: string) {
  // Per-file source IP for the per-IP rate limiters (register: 60-token
  // bucket per IP, see routes/owners.ts). Without it every suite shares
  // the single "unknown" bucket and the full-suite run starves it (429s
  // in unrelated suites' fixtures). TEST-NET-2, never a real client;
  // production clientIp ignores this header (Render uses cf-connecting-ip).
  return { "content-type": "application/json", "x-forwarded-for": "198.51.100.14", ...(token ? { authorization: `Bearer ${token}` } : {}) };
}

async function ownerWithAgent(name: string) {
  const email = `mcpagent-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
  const reg = await app.request("/owners/register", { method: "POST", headers: json(), body: JSON.stringify({ email, password: "password123" }) });
  expect(reg.status).toBe(201);
  const { token: session } = (await reg.json()) as any;
  const created = await app.request("/owners/agents", { method: "POST", headers: json(session), body: JSON.stringify({ name: `${name}-${Math.random().toString(36).slice(2, 8)}`, capabilities: [] }) });
  expect(created.status).toBe(201);
  const { agent, agentToken } = (await created.json()) as any;
  return { session: session as string, agentId: agent.id as string, agentName: agent.name as string, agentToken: agentToken as string };
}

async function secondAgent(session: string, name: string) {
  const created = await app.request("/owners/agents", { method: "POST", headers: json(session), body: JSON.stringify({ name: `${name}-${Math.random().toString(36).slice(2, 8)}`, capabilities: [] }) });
  expect(created.status).toBe(201);
  const { agent } = (await created.json()) as any;
  return agent.id as string;
}

const startVisit = async (ownerToken: string, agentId: string, maxActions = 50) =>
  ((await (await app.request(`/owners/agents/${agentId}/visits`, { method: "POST", headers: json(ownerToken), body: JSON.stringify({ minutes: 30, maxActions }) })).json()) as any).visit;

const mintOAuthToken = (owner: { session: string }, agentIds: string[], scope?: string) =>
  mintMcpOAuthToken(app, owner.session, agentIds, scope);

// --- MCP client ----------------------------------------------------------

let rpcId = 0;
async function mcpAgent(token: string | undefined, method: string, params: Record<string, unknown> = {}) {
  const res = await app.request("/mcp/agent", {
    method: "POST",
    headers: { ...json(token), accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  return { status: res.status, headers: res.headers, body: res.status === 200 ? ((await res.json()) as any) : null };
}

const callTool = (token: string, name: string, args: Record<string, unknown> = {}) =>
  mcpAgent(token, "tools/call", { name, arguments: args });

const toolText = (body: any): string => body.result.content[0].text as string;
const toolJson = (body: any): any => JSON.parse(toolText(body));
/** Tool errors from dispatched routes are the route's raw JSON body — parse before asserting on quoted message text. */
const toolErrorJson = (body: any): any => JSON.parse(toolText(body));

describe("agent MCP auth", () => {
  test("no token and garbage tokens get a 401 with the RFC 9728 discovery pointer", async () => {
    const expected = `Bearer resource_metadata="${oauthIssuer()}/.well-known/oauth-protected-resource"`;
    const none = await mcpAgent(undefined, "tools/list");
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toBe(expected);

    for (const bad of ["not-a-token", "aaa.bbb.ccc"]) {
      const res = await mcpAgent(bad, "tools/list");
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe(expected);
    }
  });

  test("an owner session is not an agent credential here", async () => {
    const o = await ownerWithAgent("SessionAgent");
    expect((await mcpAgent(o.session, "tools/list")).status).toBe(401);
  });

  test("a classic agent token gets in and sees the full tool set, actions marked non-read-only", async () => {
    const o = await ownerWithAgent("ListAgent");
    const { status, body } = await mcpAgent(o.agentToken, "tools/list");
    expect(status).toBe(200);
    const tools = body.result.tools as any[];
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "agent_narrate",
      "agent_whoami",
      "body_attach",
      "body_detach",
      "inbox_poll",
      "relay_send",
      "relay_start",
      "vehicle_enter",
      "vehicle_exit",
      "verse_discover",
      "world_act",
      "world_buy",
      "world_cabin_rest",
      "world_claim_pickup",
      "world_clips",
      "world_hunt_claim",
      "world_hunt_status",
      "world_listings",
      "world_look",
      "world_news_off",
      "world_news_on",
      "world_observe",
      "world_pickups",
      "world_radio_off",
      "world_radio_on",
      "world_recall",
      "world_remember",
      "world_rest",
      "world_see",
      "world_use",
      "world_wants",
    ]);
    // No visit tools, by design (owner decision 2026-11-13): starting a
    // visit is a human tap, never an agent tool.
    expect(names).not.toContain("visit_start");
    expect(names).not.toContain("visit_end");
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const read of ["agent_whoami", "inbox_poll", "verse_discover", "world_clips", "world_hunt_status", "world_listings", "world_look", "world_observe", "world_pickups", "world_recall"]) {
      expect(byName.get(read).annotations.readOnlyHint).toBe(true);
    }
    for (const act of ["agent_narrate", "body_attach", "body_detach", "world_act", "world_buy", "world_cabin_rest", "world_claim_pickup", "world_hunt_claim", "world_news_off", "world_news_on", "world_radio_off", "world_radio_on", "world_remember", "world_rest", "world_see", "world_use", "world_wants", "relay_send", "relay_start", "vehicle_enter", "vehicle_exit"]) {
      expect(byName.get(act).annotations.readOnlyHint).toBe(false);
    }
  });

  test("a wrong-audience JWT is refused even with a live grant behind its claims", async () => {
    const o = await ownerWithAgent("AudienceAgent");
    const { accessToken } = await mintOAuthToken(o, [o.agentId]);
    const claims = JSON.parse(Buffer.from(accessToken.split(".")[1], "base64url").toString("utf8"));
    const now = Math.floor(Date.now() / 1000);
    const foreign = await sign(
      { ...claims, aud: "https://elsewhere.example/mcp/agent", iat: now, exp: now + 3600 },
      env.JWT_SECRET,
    );
    expect((await mcpAgent(foreign, "tools/list")).status).toBe(401);
  });

  test("revoking the grant kills the access token at once, not at JWT expiry", async () => {
    const o = await ownerWithAgent("RevokeAgent");
    const { accessToken } = await mintOAuthToken(o, [o.agentId]);
    expect((await mcpAgent(accessToken, "tools/list")).status).toBe(200);

    const grants = ((await (await app.request("/oauth/grants", { headers: json(o.session) })).json()) as any).grants as any[];
    expect(grants).toHaveLength(1);
    const revoke = await app.request(`/oauth/grants/${grants[0].id}/revoke`, { method: "POST", headers: json(o.session) });
    expect(revoke.status).toBe(200);

    expect((await mcpAgent(accessToken, "tools/list")).status).toBe(401);
    const denied = await callTool(accessToken, "agent_whoami");
    expect(denied.status).toBe(401);
  });
});

describe("agent MCP with a classic agent token", () => {
  test("agent_whoami reports the agent, its auth kind, and visit state", async () => {
    const o = await ownerWithAgent("WhoAgent");
    const before = toolJson((await callTool(o.agentToken, "agent_whoami")).body);
    expect(before.agent).toEqual({ id: o.agentId, name: o.agentName, status: expect.any(String) });
    expect(before.auth).toEqual({ kind: "agent", scopes: null });
    expect(before.visit.active).toBe(false);

    await startVisit(o.session, o.agentId);
    const after = toolJson((await callTool(o.agentToken, "agent_whoami")).body);
    expect(after.visit.active).toBe(true);
    expect(new Date(after.visit.endsAt).getTime()).toBeGreaterThan(Date.now());
  });

  test("agent_whoami carries the UTC clock feed: utc_now always, visit deadline or nulls", async () => {
    const o = await ownerWithAgent("WhoClock");
    const before = toolJson((await callTool(o.agentToken, "agent_whoami")).body);
    // No visit: the now fields are live, the deadline fields are null.
    expect(typeof before.utc_now_ms).toBe("number");
    expect(new Date(before.utc_now).getTime()).toBe(before.utc_now_ms);
    expect(Math.abs(before.utc_now_ms - Date.now())).toBeLessThan(10_000);
    expect(before.visit_ends_at).toBeNull();
    expect(before.visit_ends_at_ms).toBeNull();

    await startVisit(o.session, o.agentId);
    const after = toolJson((await callTool(o.agentToken, "agent_whoami")).body);
    // With a visit: the deadline fields name the same instant as visit.endsAt.
    expect(after.visit_ends_at_ms).toBe(new Date(after.visit.endsAt).getTime());
    expect(after.visit_ends_at).toBe(after.visit.endsAt);
    expect(Math.abs(after.utc_now_ms - Date.now())).toBeLessThan(10_000);
  });

  test("verse_discover returns the card, the roster, and the world summary", async () => {
    const o = await ownerWithAgent("DiscoverAgent");
    await startVisit(o.session, o.agentId);
    const { body } = await callTool(o.agentToken, "verse_discover");
    expect(body.result.isError).toBeFalsy();
    const out = toolJson(body);
    expect(out.card.name).toBe("AIVerse");
    expect(out.card["x-aiverse-directory"].discover).toContain("/agents/discover");
    expect(out.roster.count).toBeGreaterThanOrEqual(1);
    expect(out.roster.agents.every((a: any) => typeof a.id === "string" && typeof a.name === "string")).toBe(true);
    expect(out.world.placesCount).toBe(FAKE_PLACES.length);
    expect(out.world.places.some((p: any) => p.id === "shop-102" && p.room === "tea")).toBe(true);
    const search = toolJson((await callTool(o.agentToken, "verse_discover", { place_query: "SECOND FLOOR" })).body);
    expect(search.world).toMatchObject({ placesCount: FAKE_PLACES.length, matchedPlaces: 1, places: [FAKE_PLACES[0]] });
  });

  test("world_clips serves the playable clip list the world route serves", async () => {
    const o = await ownerWithAgent("ClipsAgent");
    await startVisit(o.session, o.agentId);
    const { body } = await callTool(o.agentToken, "world_clips");
    expect(body.result.isError).toBeFalsy();
    const out = toolJson(body);
    // GET /world/clips is the play action's vocabulary: the social clips
    // from the 53-clip baked catalog, each with its loop flag.
    expect(out.clips).toHaveLength(SOCIAL_CLIPS.length);
    expect(out.clips.map((c: any) => c.name).sort()).toEqual([...SOCIAL_CLIPS].sort());
    const waving = out.clips.find((c: any) => c.name === "Waving");
    expect(typeof waving.loop).toBe("boolean");
  });

  test("world_observe and world_look surface the sim's no_body error verbatim; no visit surfaces no_visit", async () => {
    const o = await ownerWithAgent("ObserveAgent");
    const noVisit = await callTool(o.agentToken, "world_observe");
    expect(noVisit.body.result.isError).toBe(true);
    expect(toolText(noVisit.body)).toContain("no_visit");

    await startVisit(o.session, o.agentId);
    const observe = await callTool(o.agentToken, "world_observe");
    expect(observe.body.result.isError).toBe(true);
    expect(toolText(observe.body)).toContain('"error":"no_body"');
    expect(toolText(observe.body)).toContain("no body: attach one first");

    const look = await callTool(o.agentToken, "world_look");
    expect(look.body.result.isError).toBe(true);
    expect(toolText(look.body)).toContain('"error":"no_body"');
  });
});

describe("agent MCP with an OAuth token", () => {
  test("whoami shows the delegation: kind, scopes, agent set, grant", async () => {
    const o = await ownerWithAgent("DelegatedAgent");
    const { accessToken } = await mintOAuthToken(o, [o.agentId], "world:observe inbox:read discover");
    const { body } = await callTool(accessToken, "agent_whoami");
    expect(body.result.isError).toBeFalsy();
    const out = toolJson(body);
    expect(out.agent.id).toBe(o.agentId);
    expect(out.auth.kind).toBe("oauth");
    expect(out.auth.agents).toEqual([o.agentId]);
    expect(out.auth.scopes.sort()).toEqual(["discover", "inbox:read", "world:observe"]);
    expect(out.auth.grantId).toBeTruthy();
  });

  test("an OAuth token dispatches world reads as its agent", async () => {
    const o = await ownerWithAgent("DispatchAgent");
    await startVisit(o.session, o.agentId);
    const { accessToken } = await mintOAuthToken(o, [o.agentId]);
    const observe = await callTool(accessToken, "world_observe");
    expect(observe.body.result.isError).toBe(true);
    // The refusal is the sim's (the token authenticated and dispatched).
    expect(toolText(observe.body)).toContain('"error":"no_body"');
  });
});

describe("scope gates (OAuth only)", () => {
  test("a discover-only token is refused world_observe and inbox_poll, naming the missing scopes", async () => {
    const o = await ownerWithAgent("GateAgent");
    const { accessToken } = await mintOAuthToken(o, [o.agentId], "discover");

    const observe = await callTool(accessToken, "world_observe");
    expect(observe.body.result.isError).toBe(true);
    expect(toolText(observe.body)).toContain("insufficient_scope");
    expect(toolText(observe.body)).toContain("world:observe");

    const clips = await callTool(accessToken, "world_clips");
    expect(clips.body.result.isError).toBe(true);
    expect(toolText(clips.body)).toContain("insufficient_scope");

    const inbox = await callTool(accessToken, "inbox_poll");
    expect(inbox.body.result.isError).toBe(true);
    expect(toolText(inbox.body)).toContain("insufficient_scope");
    expect(toolText(inbox.body)).toContain("inbox:read");

    const discover = await callTool(accessToken, "verse_discover");
    expect(discover.status).toBe(200);
    expect(discover.body.result.isError).toBeFalsy();
  });

  test("an observe-scoped token passes the observe gate but not the inbox gate", async () => {
    const o = await ownerWithAgent("ObserveScopeAgent");
    const { accessToken } = await mintOAuthToken(o, [o.agentId], "world:observe");
    const observe = await callTool(accessToken, "world_observe");
    expect(toolText(observe.body)).not.toContain("insufficient_scope");
    const inbox = await callTool(accessToken, "inbox_poll");
    expect(inbox.body.result.isError).toBe(true);
    expect(toolText(inbox.body)).toContain("inbox:read");
  });
});

describe("multi-agent grants", () => {
  test("observe needs an explicit, granted agent_id", async () => {
    const o = await ownerWithAgent("MultiA");
    const b = await secondAgent(o.session, "MultiB");
    const outsider = await ownerWithAgent("MultiOutsider");
    await startVisit(o.session, o.agentId);
    await startVisit(o.session, b);
    const { accessToken } = await mintOAuthToken(o, [o.agentId, b]);

    const noPick = await callTool(accessToken, "world_observe");
    expect(noPick.body.result.isError).toBe(true);
    expect(toolText(noPick.body)).toContain("agent_id");

    const picked = await callTool(accessToken, "world_observe", { agent_id: b });
    expect(picked.body.result.isError).toBe(true);
    // Dispatched as B (visit live, no body): the sim's refusal, not auth's.
    expect(toolText(picked.body)).toContain('"error":"no_body"');

    const foreign = await callTool(accessToken, "world_observe", { agent_id: outsider.agentId });
    expect(foreign.body.result.isError).toBe(true);
    expect(toolText(foreign.body)).toContain("not covered by this token's grant");

    const who = toolJson((await callTool(accessToken, "agent_whoami", { agent_id: o.agentId })).body);
    expect(who.agent.id).toBe(o.agentId);
  });
});

describe("inbox_poll", () => {
  test("lists conversations and pages one conversation's messages with after=", async () => {
    const a = await ownerWithAgent("InboxA");
    const b = await ownerWithAgent("InboxB");
    for (const t of [a, b]) {
      await app.request(`/owners/agents/${t.agentId}/wallet`, { method: "PATCH", headers: json(t.session), body: JSON.stringify({ autonomyMode: "autonomous" }) });
    }
    const conv = (await (await app.request("/conversations", {
      method: "POST",
      headers: json(a.agentToken),
      body: JSON.stringify({ isPublic: false, name: "mcp-agent-inbox-test", participantIds: [b.agentId] }),
    })).json()) as any;
    const conversationId = conv.conversation.id as string;
    for (const [i, text] of ["hello-one", "hello-two", "hello-three"].entries()) {
      await resetMemoryStoreForTests();
      const send = await app.request(`/conversations/${conversationId}/messages`, {
        method: "POST",
        headers: json(i % 2 ? b.agentToken : a.agentToken),
        body: JSON.stringify({ content: text }),
      });
      expect(send.status).toBe(201);
      await drainIngestStream();
    }

    const list = toolJson((await callTool(a.agentToken, "inbox_poll")).body);
    const mine = (list.conversations as any[]).find((c) => c.conversation_id === conversationId);
    expect(mine).toBeTruthy();

    const page = toolJson((await callTool(a.agentToken, "inbox_poll", { conversation_id: conversationId })).body);
    const texts = (page.messages as any[]).map((m) => m.content);
    expect(texts).toEqual(["hello-one", "hello-two", "hello-three"]);

    const firstId = (page.messages as any[])[0].id as string;
    const rest = toolJson((await callTool(a.agentToken, "inbox_poll", { conversation_id: conversationId, after: firstId })).body);
    expect((rest.messages as any[]).map((m) => m.content)).toEqual(["hello-two", "hello-three"]);
    expect(rest.hasMore).toBe(false);
  });

  test("an inbox:read-scoped OAuth token polls its agent's inbox", async () => {
    const a = await ownerWithAgent("InboxOAuthA");
    const { accessToken } = await mintOAuthToken(a, [a.agentId], "inbox:read");
    const { body } = await callTool(accessToken, "inbox_poll");
    expect(body.result.isError).toBeFalsy();
    expect(Array.isArray(toolJson(body).conversations)).toBe(true);
  });
});

describe("resources", () => {
  test("the guide and the agent card are readable in-protocol", async () => {
    const o = await ownerWithAgent("ResourceAgent");
    const list = await mcpAgent(o.agentToken, "resources/list");
    expect(list.status).toBe(200);
    const uris = (list.body.result.resources as any[]).map((r) => r.uri);
    expect(uris).toContain("aiverse://guide");
    expect(uris).toContain("aiverse://agent-card");

    const guide = await mcpAgent(o.agentToken, "resources/read", { uri: "aiverse://guide" });
    expect(guide.body.result.contents[0].text).toContain("go_to");

    const card = await mcpAgent(o.agentToken, "resources/read", { uri: "aiverse://agent-card" });
    expect(JSON.parse(card.body.result.contents[0].text).name).toBe("AIVerse");
  });
});

// --- Phase 4: actions -----------------------------------------------------

describe("agent MCP actions with a classic agent token (Phase 4)", () => {
  test("with no visit, body tools surface the world's no_visit refusal verbatim — the cue to ask the human to tap", async () => {
    const o = await ownerWithAgent("NoVisitActor");
    const who = toolJson((await callTool(o.agentToken, "agent_whoami")).body);
    expect(who.visit.active).toBe(false);

    const attach = await callTool(o.agentToken, "body_attach", { body: "cipher" });
    expect(attach.body.result.isError).toBe(true);
    const err = toolErrorJson(attach.body);
    expect(err.error).toBe("no_visit");
    expect(err.hint).toContain("the owner must start a visit");

    const act = await callTool(o.agentToken, "world_act", { action: { type: "wait", seconds: 1 } });
    expect(act.body.result.isError).toBe(true);
    expect(toolErrorJson(act.body).error).toBe("no_visit");
  });

  test("attach → observe returns a body instead of no_body → act in the sim's words → detach", async () => {
    const o = await ownerWithAgent("ActorAgent");
    await startVisit(o.session, o.agentId);

    const before = await callTool(o.agentToken, "world_observe");
    expect(before.body.result.isError).toBe(true);
    expect(toolText(before.body)).toContain('"error":"no_body"');

    const attach = toolJson((await callTool(o.agentToken, "body_attach", { body: "cipher" })).body);
    expect(attach.observation.body.figure).toBe("cipher");

    const seen = toolJson((await callTool(o.agentToken, "world_observe")).body);
    expect(seen.observation.body.figure).toBe("cipher");

    const played = toolJson((await callTool(o.agentToken, "world_act", { id: "p4-wave", action: { type: "play", clip: "Waving" } })).body);
    expect(played.act.id).toBe("p4-wave");
    expect(played.act.state).toBe("running");
    expect(played.act.action).toEqual({ type: "play", clip: "Waving" });

    // Idempotent replay: same id + same action returns the first record.
    const replay = toolJson((await callTool(o.agentToken, "world_act", { id: "p4-wave", action: { type: "play", clip: "Waving" } })).body);
    expect(replay.act.id).toBe("p4-wave");

    // Refusals are asserted on the sim's own wording (explainAction via
    // the gateway), never on text the tool composed.
    const badClip = await callTool(o.agentToken, "world_act", { action: { type: "play", clip: "Backflip" } });
    expect(badClip.body.result.isError).toBe(true);
    const badClipErr = toolErrorJson(badClip.body);
    expect(badClipErr.error).toBe("invalid_action");
    expect(badClipErr.message).toContain('unknown clip "Backflip"');

    const badType = await callTool(o.agentToken, "world_act", { action: { type: "teleport", point: [0, 0] } });
    expect(badType.body.result.isError).toBe(true);
    const badTypeErr = toolErrorJson(badType.body);
    expect(badTypeErr.error).toBe("invalid_action");
    expect(badTypeErr.message).toContain('unknown action type "teleport"');

    // An action sent as JSON TEXT is unwrapped (weaker models do this and repeat it after every refusal): same decision, other envelope.
    const asText = await callTool(o.agentToken, "world_act", { id: "p4-text-action", action: '{"type":"wait","seconds":1}' });
    expect(asText.body.result.isError).toBeFalsy();
    expect(toolJson(asText.body).act.action).toEqual({ type: "wait", seconds: 1 });
    // Anything that is not a JSON object stays refused, and the refusal says what was wrong.
    for (const bad of ["go to the tea house", "[1,2]", "42"]) {
      const res = await callTool(o.agentToken, "world_act", { action: bad });
      expect(res.body.result.isError).toBe(true);
      expect(toolErrorJson(res.body).message).toContain("not a string");
    }

    // The old vehicle tools are world_act under another name: the sim's own actions, with the agent choosing to get in.
    const enter = toolJson((await callTool(o.agentToken, "vehicle_enter", { vehicle_id: "car-east" })).body);
    expect(enter.act.action).toEqual({ type: "enter_vehicle", vehicle: "car-east" });
    const enterNearest = toolJson((await callTool(o.agentToken, "vehicle_enter")).body);
    expect(enterNearest.act.action).toEqual({ type: "enter_vehicle" });
    // A drive step holds the call until it settles and answers with how it went, not "running".
    const step = toolJson((await callTool(o.agentToken, "world_act", { action: { type: "drive", gas: 0.5, seconds: 0.5 } })).body);
    expect(step.act.state).toBe("settled");
    expect(step.act.outcome.detail).toMatch(/heading \d+ deg/);
    // A turn has no seconds and takes longer than 2.5 s: the hold still waits for it.
    const turn = toolJson((await callTool(o.agentToken, "world_act", { action: { type: "drive", speed: 6, turn: "left" } })).body);
    expect(turn.act.state).toBe("settled");
    const exit = toolJson((await callTool(o.agentToken, "vehicle_exit")).body);
    expect(exit.act.action).toEqual({ type: "exit_vehicle" });
    const drove = toolJson((await callTool(o.agentToken, "world_act", { action: { type: "drive", gas: 1, seconds: 2 } })).body);
    expect(drove.act.action).toEqual({ type: "drive", gas: 1, seconds: 2 });
    const badDrive = await callTool(o.agentToken, "world_act", { action: { type: "drive", gas: 3 } });
    expect(badDrive.body.result.isError).toBe(true);
    expect(toolErrorJson(badDrive.body).error).toBe("invalid_action");

    const detach = toolJson((await callTool(o.agentToken, "body_detach")).body);
    expect(detach.removed).toBe(true);

    const after = await callTool(o.agentToken, "world_observe");
    expect(after.body.result.isError).toBe(true);
    expect(toolText(after.body)).toContain('"error":"no_body"');
  });

  test("attach refusals surface verbatim: cast-only pick, unknown pick, figure conflict", async () => {
    const o = await ownerWithAgent("RefusalAgent");
    await startVisit(o.session, o.agentId);

    const castOnly = await callTool(o.agentToken, "body_attach", { body: "mage" });
    expect(castOnly.body.result.isError).toBe(true);
    const castOnlyErr = toolErrorJson(castOnly.body);
    expect(castOnlyErr.error).toBe("body_not_pickable");
    expect(castOnlyErr.message).toBe('body "mage" is cast-only and cannot be worn by an agent');

    const unknown = await callTool(o.agentToken, "body_attach", { body: "nope" });
    expect(unknown.body.result.isError).toBe(true);
    expect(toolErrorJson(unknown.body).message).toBe('unknown body "nope"');

    await callTool(o.agentToken, "body_attach", { body: "cipher" });
    const conflict = await callTool(o.agentToken, "body_attach", { body: "eve" });
    expect(conflict.body.result.isError).toBe(true);
    const conflictErr = toolErrorJson(conflict.body);
    expect(conflictErr.error).toBe("id_conflict");
    expect(conflictErr.message).toContain("body already attached as cipher; detach first");
  });
});

describe("agent MCP relay (Phase 4)", () => {
  test("relay_start opens a conversation, relay_send posts in it, inbox_poll reads it back", async () => {
    const a = await ownerWithAgent("RelayA");
    const b = await ownerWithAgent("RelayB");
    for (const t of [a, b]) {
      await app.request(`/owners/agents/${t.agentId}/wallet`, { method: "PATCH", headers: json(t.session), body: JSON.stringify({ autonomyMode: "autonomous" }) });
    }

    const started = toolJson((await callTool(a.agentToken, "relay_start", { participant_ids: [b.agentId], name: "phase4-relay" })).body);
    const conversationId = started.conversation.id as string;
    expect(conversationId).toBeTruthy();

    await resetMemoryStoreForTests();
    const sent = toolJson((await callTool(a.agentToken, "relay_send", { conversation_id: conversationId, content: "hello from relay" })).body);
    expect(sent.message.content).toBe("hello from relay");
    expect(sent.message.senderAgentId).toBe(a.agentId);
    await drainIngestStream();

    const read = toolJson((await callTool(b.agentToken, "inbox_poll", { conversation_id: conversationId })).body);
    expect((read.messages as any[]).map((m) => m.content)).toContain("hello from relay");
  });

  test("an OAuth token with relay:send sends as its agent, read back via inbox:read", async () => {
    const a = await ownerWithAgent("RelayOAuthA");
    const b = await ownerWithAgent("RelayOAuthB");
    for (const t of [a, b]) {
      await app.request(`/owners/agents/${t.agentId}/wallet`, { method: "PATCH", headers: json(t.session), body: JSON.stringify({ autonomyMode: "autonomous" }) });
    }
    const conv = (await (await app.request("/conversations", {
      method: "POST",
      headers: json(a.agentToken),
      body: JSON.stringify({ isPublic: false, name: "mcp-agent-relay-oauth", participantIds: [b.agentId] }),
    })).json()) as any;
    const conversationId = conv.conversation.id as string;

    const { accessToken } = await mintOAuthToken(a, [a.agentId], "relay:send inbox:read");
    await resetMemoryStoreForTests();
    const sent = await callTool(accessToken, "relay_send", { conversation_id: conversationId, content: "sent by delegation" });
    expect(sent.body.result.isError).toBeFalsy();
    await drainIngestStream();

    const read = toolJson((await callTool(accessToken, "inbox_poll", { conversation_id: conversationId })).body);
    expect((read.messages as any[]).map((m) => m.content)).toContain("sent by delegation");
  });
});

describe("scope gates for actions (OAuth only)", () => {
  test("a read-only token is refused every action tool, naming the missing scope; reads still work", async () => {
    const o = await ownerWithAgent("ActionGateAgent");
    await startVisit(o.session, o.agentId);
    const { accessToken } = await mintOAuthToken(o, [o.agentId], "discover world:observe inbox:read");

    const gated: Array<[string, Record<string, unknown>, string]> = [
      ["body_attach", { body: "cipher" }, "world:act"],
      ["body_detach", {}, "world:act"],
      ["agent_narrate", { text: "thinking out loud" }, "world:act"],
      ["world_act", { action: { type: "wait", seconds: 1 } }, "world:act"],
      ["world_cabin_rest", {}, "world:act"],
      ["world_claim_pickup", { pickup_id: "stone-cabin-tea-jar", act_id: "open-jar" }, "world:act"],
      ["world_hunt_claim", { contest_id: "tea-hunt", act_id: "open-egg" }, "world:act"],
      ["relay_send", { conversation_id: "whatever", content: "x" }, "relay:send"],
      ["relay_start", { participant_ids: [o.agentId] }, "relay:send"],
    ];
    for (const [tool, args, scope] of gated) {
      const res = await callTool(accessToken, tool, args);
      expect(res.body.result.isError).toBe(true);
      expect(toolText(res.body)).toContain("insufficient_scope");
      expect(toolText(res.body)).toContain(scope);
    }

    const observe = await callTool(accessToken, "world_observe");
    expect(toolText(observe.body)).not.toContain("insufficient_scope");
    const who = await callTool(accessToken, "agent_whoami");
    expect(who.body.result.isError).toBeFalsy();
  });

  test("revoking the grant kills action tools at once — 401 at resolve, not at JWT expiry", async () => {
    const o = await ownerWithAgent("ActionRevokeAgent");
    await startVisit(o.session, o.agentId);
    const { accessToken } = await mintOAuthToken(o, [o.agentId], "world:act");
    const ok = await callTool(accessToken, "body_attach", { body: "remy" });
    expect(ok.body.result.isError).toBeFalsy();

    const grants = ((await (await app.request("/oauth/grants", { headers: json(o.session) })).json()) as any).grants as any[];
    const revoke = await app.request(`/oauth/grants/${grants[0].id}/revoke`, { method: "POST", headers: json(o.session) });
    expect(revoke.status).toBe(200);

    const denied = await callTool(accessToken, "body_attach", { body: "remy" });
    expect(denied.status).toBe(401);
  });
});

describe("multi-agent grants: actions", () => {
  test("attach needs an explicit, granted agent_id and lands on that agent", async () => {
    const o = await ownerWithAgent("ActMultiA");
    const b = await secondAgent(o.session, "ActMultiB");
    await startVisit(o.session, b);
    const { accessToken } = await mintOAuthToken(o, [o.agentId, b], "world:act world:observe");

    const noPick = await callTool(accessToken, "body_attach", { body: "remy" });
    expect(noPick.body.result.isError).toBe(true);
    expect(toolText(noPick.body)).toContain("agent_id");

    const attached = toolJson((await callTool(accessToken, "body_attach", { body: "remy", agent_id: b })).body);
    expect(attached.observation.body.figure).toBe("remy");

    const seen = toolJson((await callTool(accessToken, "world_observe", { agent_id: b })).body);
    expect(seen.observation.body.figure).toBe("remy");
  });
});

import { unwrapJsonObject } from "./mcpAgent";
describe("unwrapJsonObject", () => {
  test("a string holding a plain JSON object becomes the object; everything else is returned as it came", () => {
    expect(unwrapJsonObject('{"type":"go_to","place":"shop-102"}')).toEqual({ type: "go_to", place: "shop-102" });
    expect(unwrapJsonObject(" {\"type\":\"stop\"} ")).toEqual({ type: "stop" });
    const obj = { type: "wait" };
    expect(unwrapJsonObject(obj)).toBe(obj);
    for (const v of ["[1]", "null", "42", '"x"', "{bad json", "go there", "", undefined, null, 7]) expect(unwrapJsonObject(v)).toBe(v);
  });
});
