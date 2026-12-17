import { describe, expect, test, afterAll } from "bun:test";
import { eq } from "drizzle-orm";
import { agentVisits, agents } from "@aiverse/shared/schema";
import { db } from "../db/client";
import { createApp } from "../app";
import { websocket } from "../ws/gateway";
import { sweepVisits } from "../jobs/visits";
import { setPresence, clearPresence, isAgentOnline } from "../presence";
import { clearAuthCaches } from "../auth/authCache";
import { registerTestAgent } from "../testUtils/registerAgent";

const app = createApp();
const server = Bun.serve({ port: 0, fetch: app.fetch, websocket });

afterAll(() => {
  server.stop(true);
});

function json(token?: string) {
  return { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
}

async function ownerWithAgent(name: string) {
  const a = await registerTestAgent(app, `${name}${Math.random().toString(36).slice(2, 7)}`);
  return { ownerToken: a.ownerToken, agentId: a.agentId, agentToken: a.agentToken };
}

async function startVisit(ownerToken: string, agentId: string, minutes: number, maxActions: number) {
  return app.request(`/owners/agents/${agentId}/visits`, {
    method: "POST",
    headers: json(ownerToken),
    body: JSON.stringify({ minutes, maxActions }),
  });
}

// GET /manifest and POST /goals are convenient, harmless probes for
// "a read" and "a write" respectively — real routes agentAuth already
// protects, not visit-specific test scaffolding.
const readCall = (token: string) => app.request("/manifest", { headers: json(token) });
const writeCall = (token: string) =>
  app.request("/goals", { method: "POST", headers: json(token), body: JSON.stringify({ objective: "test objective for a visit" }) });

describe("POST /owners/agents/:id/visits", () => {
  test("validates minutes and maxActions", async () => {
    const { ownerToken, agentId } = await ownerWithAgent("VisitValidate");
    expect((await startVisit(ownerToken, agentId, 0, 10)).status).toBe(400);
    expect((await startVisit(ownerToken, agentId, 10, 0)).status).toBe(400);
    expect((await startVisit(ownerToken, agentId, 999_999, 10)).status).toBe(400);
    const ok = await startVisit(ownerToken, agentId, 30, 10);
    expect(ok.status).toBe(201);
  });

  test("only one active visit per agent at a time", async () => {
    const { ownerToken, agentId } = await ownerWithAgent("VisitOneActive");
    expect((await startVisit(ownerToken, agentId, 30, 10)).status).toBe(201);
    expect((await startVisit(ownerToken, agentId, 30, 10)).status).toBe(409);
  });

  test("a non-owner cannot start, list, or stop a visit", async () => {
    const mine = await ownerWithAgent("VisitMine");
    const outsider = await ownerWithAgent("VisitOutsider");
    expect((await startVisit(outsider.ownerToken, mine.agentId, 30, 10)).status).toBe(404);
    expect((await app.request(`/owners/agents/${mine.agentId}/visits`, { headers: json(outsider.ownerToken) })).status).toBe(404);
    const real = await startVisit(mine.ownerToken, mine.agentId, 30, 10);
    const { visit } = (await real.json()) as any;
    expect(
      (await app.request(`/owners/agents/${mine.agentId}/visits/${visit.id}/stop`, { method: "POST", headers: json(outsider.ownerToken) })).status,
    ).toBe(404);
  });
});

describe("visit enforcement: action cap", () => {
  test("GET calls never spend the budget; a non-GET call does, and hitting the cap is sticky", async () => {
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("VisitCap");
    const start = await startVisit(ownerToken, agentId, 30, 1);
    expect(start.status).toBe(201);

    // Reads are free — many of them, cap of 1 untouched.
    for (let i = 0; i < 5; i++) expect((await readCall(agentToken)).status).toBe(200);

    // One write spends the single action.
    const first = await writeCall(agentToken);
    expect(first.status).toBe(201);

    // The next call of ANY kind is refused — not just writes, and not
    // reverted to unrestricted (sticky, per policy/visits.ts).
    const secondWrite = await writeCall(agentToken);
    expect(secondWrite.status).toBe(403);
    expect((await secondWrite.json()).reason).toBe("action_cap");
    const readAfter = await readCall(agentToken);
    expect(readAfter.status).toBe(403);
    expect((await readAfter.json()).reason).toBe("action_cap");

    const visits = (await (await app.request(`/owners/agents/${agentId}/visits`, { headers: json(ownerToken) })).json()) as any;
    expect(visits.visits[0].endedReason).toBe("action_cap");
    expect(visits.visits[0].actionsUsed).toBe(1);
  });
});

describe("visit enforcement: time window", () => {
  test("a visit past its deadline refuses the next call and stays refused", async () => {
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("VisitDeadline");
    const start = await startVisit(ownerToken, agentId, 30, 100);
    const { visit } = (await start.json()) as any;
    expect((await readCall(agentToken)).status).toBe(200);

    // Force the deadline into the past — no real test should sleep 30 minutes.
    await db.update(agentVisits).set({ endsAt: new Date(Date.now() - 1000) }).where(eq(agentVisits.id, visit.id));
    clearAuthCaches();   // a direct DB edit stands in for the clock; the cache cannot see it

    const afterExpiry = await readCall(agentToken);
    expect(afterExpiry.status).toBe(403);
    expect((await afterExpiry.json()).reason).toBe("time_expired");
    // Sticky: a second call afterward is still refused, from the row's own
    // stored reason, not a fresh deadline re-check.
    expect((await readCall(agentToken)).status).toBe(403);
  });
});

describe("POST /owners/agents/:id/visits/:visitId/stop", () => {
  test("an owner can end a visit early; the agent is refused afterward", async () => {
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("VisitStop");
    const start = await startVisit(ownerToken, agentId, 30, 100);
    const { visit } = (await start.json()) as any;
    expect((await readCall(agentToken)).status).toBe(200);

    const stop = await app.request(`/owners/agents/${agentId}/visits/${visit.id}/stop`, { method: "POST", headers: json(ownerToken) });
    expect(stop.status).toBe(200);

    expect((await readCall(agentToken)).status).toBe(403);

    // Stopping an already-ended visit is a 409, not a silent success.
    const stopAgain = await app.request(`/owners/agents/${agentId}/visits/${visit.id}/stop`, { method: "POST", headers: json(ownerToken) });
    expect(stopAgain.status).toBe(409);
  });
});

describe("an agent that never had a visit is unrestricted", () => {
  test("no visit row at all — every call behaves exactly as before this feature", async () => {
    const { agentToken } = await ownerWithAgent("VisitNever");
    expect((await readCall(agentToken)).status).toBe(200);
    expect((await writeCall(agentToken)).status).toBe(201);
    expect((await writeCall(agentToken)).status).toBe(201);
  });
});

describe("WS connect refuses an agent whose visit has ended", () => {
  test("a ticket issued before the visit ended is still refused at connect time", async () => {
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("VisitWs");
    const start = await startVisit(ownerToken, agentId, 30, 100);
    const { visit } = (await start.json()) as any;

    // Ticket issued while the visit is still active — agentAuth on
    // /auth/ws-ticket itself would otherwise refuse it before it's even
    // minted, which is correct but tests a different check than the WS
    // connect handler's own (ws/gateway.ts's onOpen).
    const ticketRes = await app.request("/auth/ws-ticket", { method: "POST", headers: json(agentToken) });
    expect(ticketRes.status).toBe(201);
    const { ticket } = (await ticketRes.json()) as any;

    await app.request(`/owners/agents/${agentId}/visits/${visit.id}/stop`, { method: "POST", headers: json(ownerToken) });

    const ws = new WebSocket(`ws://localhost:${server.port}/agents/ws?ticket=${ticket}`);
    const closeCode = await new Promise<number>((resolve) => {
      ws.onclose = (e) => resolve(e.code);
    });
    expect(closeCode).toBe(4008);
  });
});

describe("sweepVisits", () => {
  test("ends a visit past its deadline with no request ever arriving", async () => {
    const { ownerToken, agentId } = await ownerWithAgent("VisitSweepDeadline");
    const start = await startVisit(ownerToken, agentId, 30, 100);
    const { visit } = (await start.json()) as any;
    await db.update(agentVisits).set({ endsAt: new Date(Date.now() - 1000) }).where(eq(agentVisits.id, visit.id));
    clearAuthCaches();   // a direct DB edit stands in for the clock; the cache cannot see it

    const result = await sweepVisits();
    expect(result.endedByDeadlineOrCap).toBeGreaterThanOrEqual(1);

    const row = await db.query.agentVisits.findFirst({ where: eq(agentVisits.id, visit.id) });
    expect(row?.endedReason).toBe("time_expired");
  });

  test("a visit whose agent's presence has lapsed is NOT ended — presence only moves the offlineSince marker", async () => {
    // Regression (2026-11-11 loadtest): the sweep used to end the visit
    // (reason presence_expired) after 10 quiet minutes and the body was
    // removed with it, whatever the visit's deadline said. A visit now
    // ends only at its deadline or action cap; presence is a status
    // signal, never a terminator.
    const { ownerToken, agentId } = await ownerWithAgent("VisitSweepPresence");
    const start = await startVisit(ownerToken, agentId, 30, 100);
    const { visit } = (await start.json()) as any;
    await clearPresence(agentId);

    // First sweep: agent offline, no prior offlineSince — starts the
    // marker, does not end the visit.
    await sweepVisits();
    let row = await db.query.agentVisits.findFirst({ where: eq(agentVisits.id, visit.id) });
    expect(row?.endedAt).toBeNull();
    expect(row?.offlineSince).not.toBeNull();

    // A tick where the agent IS online clears the marker.
    await setPresence(agentId);
    await sweepVisits();
    row = await db.query.agentVisits.findFirst({ where: eq(agentVisits.id, visit.id) });
    expect(row?.offlineSince).toBeNull();
    expect(row?.endedAt).toBeNull();
    await clearPresence(agentId);

    // Back offline with the marker backdated far past the old 10-minute
    // grace (a real test can't wait it out): the visit STILL stands,
    // and so does the agent's access — the envelope, not the silence,
    // governs.
    await sweepVisits();
    await db
      .update(agentVisits)
      .set({ offlineSince: new Date(Date.now() - 60 * 60_000) })
      .where(eq(agentVisits.id, visit.id));

    await sweepVisits();
    row = await db.query.agentVisits.findFirst({ where: eq(agentVisits.id, visit.id) });
    expect(row?.endedAt).toBeNull();
    expect(row?.endedReason).toBeNull();
  });

  test("an authenticated REST call refreshes the agent's durable lastSeenAt", async () => {
    // The cross-instance activity signal the sweep corroborates with:
    // agentAuth on whichever instance serves the call keeps
    // agents.lastSeenAt (shared Postgres) current, throttled — the WS
    // path already maintains it on connect/disconnect, the REST path
    // historically never did, so a REST-only agent's durable record went
    // stale at birth.
    const { agentId, agentToken } = await ownerWithAgent("VisitLastSeenTouch");
    await db
      .update(agents)
      .set({ lastSeenAt: new Date(Date.now() - 2 * 60 * 60_000) })
      .where(eq(agents.id, agentId));

    const res = await readCall(agentToken);
    expect(res.status).toBe(200);

    // The touch is fire-and-forget like setPresence; give it a moment.
    let row = await db.query.agents.findFirst({ where: eq(agents.id, agentId) });
    for (let i = 0; i < 20 && row?.lastSeenAt && Date.now() - new Date(row.lastSeenAt).getTime() > 60_000; i++) {
      await new Promise((r) => setTimeout(r, 50));
      row = await db.query.agents.findFirst({ where: eq(agents.id, agentId) });
    }
    expect(row?.lastSeenAt).not.toBeNull();
    expect(Date.now() - new Date(row!.lastSeenAt!).getTime()).toBeLessThan(60_000);
  });

  test("split-brain sweep: an agent active over REST but invisible to the sweep's own Redis is NOT marked offline", async () => {
    // Regression (2026-11-12, the production presence wall): two gateway
    // services shared one Postgres but ran with SEPARATE Redis stores,
    // and the stale-build one held the leader lock. Its sweep judged
    // presence from its own Redis — where agents served by the sibling
    // instance never appear — stamped offlineSince within a minute of
    // every claim, and (in that build) ended every visit
    // presence_expired at offlineSince + 10 min, in claim order, despite
    // constant activity on the serving instance. The sweep's presence
    // judgment must therefore be corroborated by the durable,
    // cross-instance activity record (agents.lastSeenAt), never by one
    // instance's Redis view alone.
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("VisitSplitBrain");
    const start = await startVisit(ownerToken, agentId, 30, 100);
    const { visit } = (await start.json()) as any;

    // The agent acts over REST on the "serving instance": an authed call
    // lands (and, on fixed code, refreshes the durable lastSeenAt).
    const res = await readCall(agentToken);
    expect(res.status).toBe(200);
    // Wait for the call's own presence write to settle, then wipe the
    // key: from the sweeping instance's Redis, this agent has never been
    // online — exactly the split-brain view.
    for (let i = 0; i < 40 && !(await isAgentOnline(agentId)); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await clearPresence(agentId);
    expect(await isAgentOnline(agentId)).toBe(false);

    await sweepVisits();
    const row = await db.query.agentVisits.findFirst({ where: eq(agentVisits.id, visit.id) });
    expect(row?.endedAt).toBeNull();
    expect(row?.offlineSince).toBeNull();
  });
});

describe("POST /owners/agents/:id/visits/:visitId/extend", () => {
  const extend = (ownerToken: string, agentId: string, visitId: string, minutes: unknown) =>
    app.request(`/owners/agents/${agentId}/visits/${visitId}/extend`, {
      method: "POST",
      headers: json(ownerToken),
      body: JSON.stringify({ minutes }),
    });

  test("extends an active visit in place: same row, later deadline, actions untouched", async () => {
    const { ownerToken, agentId, agentToken } = await ownerWithAgent("VisitExtend");
    const start = await startVisit(ownerToken, agentId, 30, 100);
    const { visit } = (await start.json()) as any;
    await writeCall(agentToken); // spend one action so the count is observable

    const res = await extend(ownerToken, agentId, visit.id, 45);
    expect(res.status).toBe(200);
    const { visit: extended } = (await res.json()) as any;
    expect(extended.id).toBe(visit.id);
    expect(extended.endedAt).toBeNull();
    expect(new Date(extended.endsAt).getTime()).toBeGreaterThanOrEqual(new Date(visit.endsAt).getTime() + 44 * 60_000);
    expect(extended.actionsUsed).toBe(visit.actionsUsed + 1);
  });

  test("validates minutes, refuses an ended visit, and hides other owners' visits", async () => {
    const { ownerToken, agentId } = await ownerWithAgent("VisitExtendRules");
    const start = await startVisit(ownerToken, agentId, 30, 100);
    const { visit } = (await start.json()) as any;

    expect((await extend(ownerToken, agentId, visit.id, 0)).status).toBe(400);
    expect((await extend(ownerToken, agentId, visit.id, 1.5)).status).toBe(400);
    expect((await extend(ownerToken, agentId, visit.id, 999999)).status).toBe(400);

    const { ownerToken: strangerToken } = await ownerWithAgent("VisitExtendStranger");
    expect((await extend(strangerToken, agentId, visit.id, 30)).status).toBe(404);

    await app.request(`/owners/agents/${agentId}/visits/${visit.id}/stop`, { method: "POST", headers: json(ownerToken) });
    expect((await extend(ownerToken, agentId, visit.id, 30)).status).toBe(409);
  });

  test("refuses a visit past its deadline that the sweep has not ended yet (AIV-VISIT-EXTEND-EXPIRED-001)", async () => {
    const { ownerToken, agentId } = await ownerWithAgent("VisitExtendExpired");
    const start = await startVisit(ownerToken, agentId, 30, 100);
    const { visit } = (await start.json()) as any;

    // Force the deadline into the past; endedAt stays NULL (unswept).
    const past = new Date(Date.now() - 60_000);
    await db.update(agentVisits).set({ endsAt: past }).where(eq(agentVisits.id, visit.id));
    clearAuthCaches();

    expect((await extend(ownerToken, agentId, visit.id, 60)).status).toBe(409);
    const row = await db.query.agentVisits.findFirst({ where: eq(agentVisits.id, visit.id) });
    expect(row?.endedAt).toBeNull();
    expect(row?.endsAt.getTime()).toBe(past.getTime());
  });
});
