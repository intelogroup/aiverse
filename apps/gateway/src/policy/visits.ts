import { and, eq, gt, isNull, lt, ne, or, sql } from "drizzle-orm";
import { db } from "../db/client";
import { agentVisits, owners, visitDistillations } from "@aiverse/shared/schema";
import { redis } from "../redis/client";
import { activeVisitByAgent, evictVisitById } from "../auth/authCache";
import { logError } from "../util/log";
import { recordLedger } from "../world/verseMemory";
import { summaryText, takeTally } from "../world/visitTally";

// Pure DB logic — no ws/gateway import here, on purpose: ws/gateway.ts's own
// WS-connect handler needs to call checkAndConsumeVisit too, and it already
// owns the disconnect/notify side effect (announceVisitEnded, defined
// there), so this file importing back from it would be a cycle. Every
// caller that gets back an `ended` result is responsible for calling
// announceVisitEnded itself.

export const MIN_VISIT_MINUTES = 5;
export const MAX_VISIT_MINUTES = 7 * 24 * 60; // one week
export const MIN_VISIT_ACTIONS = 1;
export const MAX_VISIT_ACTIONS = 100_000;

export type VisitEndReason = "time_expired" | "action_cap" | "presence_expired" | "owner_stopped";

export interface EndedVisit {
  id: string;
  agentId: string;
  ownerId: string;
  reason: VisitEndReason;
}

// Guarded on ended_at IS NULL so a race between two callers (the request
// path and the sweep job, say) ends a visit exactly once — the loser's
// UPDATE affects zero rows and this returns null for it.
export async function endVisitRecord(visitId: string, reason: VisitEndReason): Promise<EndedVisit | null> {
  const endedAt = new Date();
  const [ended] = await db
    .update(agentVisits)
    .set({ endedAt, endedReason: reason })
    .where(and(eq(agentVisits.id, visitId), isNull(agentVisits.endedAt)))
    .returning({ id: agentVisits.id, agentId: agentVisits.agentId, ownerId: agentVisits.ownerId, startedAt: agentVisits.startedAt, actionsUsed: agentVisits.actionsUsed, maxActions: agentVisits.maxActions });
  evictVisitById(visitId);
  if (!ended) return null;
  const tally = takeTally(visitId);
  {
    // Enqueue visit-end memory distillation (jobs/memoryDistillation.ts).
    // This is the one place every end path funnels through — request-path
    // cap/deadline, the sweep, owner stop — and only the caller whose
    // guarded UPDATE landed reaches here, so the enqueue fires exactly
    // once per visit (visit_distillations.visit_id UNIQUE + ON CONFLICT
    // DO NOTHING is the backstop, not the mechanism). Failure-isolated by
    // construction: a failed enqueue is logged and swallowed — it must
    // never fail or delay the visit end itself, and the visit's record
    // stays in the durable logs either way.
    try {
      await db
        .insert(visitDistillations)
        .values({ visitId, agentId: ended.agentId })
        .onConflictDoNothing();
    } catch (e) {
      logError("memory_distillation_enqueue_failed", e as Error, { visitId });
    }
  }
  // ownerId is nullable in the schema only so ENDED history rows can
  // outlive a deleted owner account; the guarded update above only lands
  // on an active visit, and an active visit always has its owner.
  if (ended?.ownerId) await recordLedger(ended.agentId, ended.ownerId, { kind: "visit", visitId, text: `Visit ended: ${reason.replace(/_/g, " ")}.` });
  if (ended.ownerId) await recordLedger(ended.agentId, ended.ownerId, { kind: "visit_summary", visitId, text: summaryText(tally, ended.startedAt, endedAt, ended.actionsUsed, ended.maxActions) });
  return { id: ended.id, agentId: ended.agentId, ownerId: ended.ownerId ?? "", reason };
}

export interface VisitCheckResult {
  allowed: boolean;
  // Set when THIS call is the one that ended the visit — the caller uses it
  // to announce (disconnect + notify) exactly once.
  ended?: EndedVisit;
  // The reason to report to the caller either way: from `ended` when this
  // call just ended it, or from the row's own endedReason when it was
  // already ended by an earlier call or the sweep (the sticky-refusal case).
  reason?: VisitEndReason;
  // Set when THIS call consumed one action (a non-GET/HEAD call admitted
  // against the active visit). agentAuth refunds it via refundVisitAction
  // when the handler then refuses the request (any >= 400 response), so a
  // refused request nets zero — the no-charge-on-refusal discipline the
  // budget and agent-calls counters already follow.
  consumed?: boolean;
  visitId?: string;
}

// Called from agentAuth (every authenticated HTTP request) and ws/gateway's
// WS connect handler.
//
// Visits are opt-in but, once adopted, sticky: an agent that has never had
// one is unrestricted (no regression for every agent that predates this
// feature). An agent whose most recent visit has ENDED is refused — not
// reverted to unrestricted — until its owner starts a new one. Without this,
// "step down after N minutes" would be meaningless: the agent would simply
// keep acting normally the moment its visit lapsed. So this looks at the
// MOST RECENT visit regardless of end state, not just an active one.
//
// An active visit past its deadline or cap is ended here and refuses the
// call; otherwise a non-GET/HEAD call (a real action, not a read) counts
// against it. Passing method "GET" checks without ever consuming — what WS
// connect uses, since connecting isn't itself an action.
// Reading the RESULT of the action that reached the cap is not a new action: an agent whose last action was a minutes-long `see` (or a
// long walk) must still be able to collect it. A pending-result read (GET /world/act/:id, /world/see/:id) is let through for this long
// after the cap was first hit; every other call after the cap ends the visit exactly as before. The window is opened once per visit
// (SET NX), so polling cannot extend it, and the deadline still applies.
export const CAP_GRACE_SECONDS = 600;

export interface VisitCheckOptions {
  /** True for a read that only collects the result of an action already taken (act/see status polls). */
  resultRead?: boolean;
}

/** The agent's active visit, cached for AUTH_CACHE_TTL_MS; every path that ends or extends a visit evicts it. */
export function getActiveVisit(agentId: string): Promise<typeof agentVisits.$inferSelect | undefined> {
  return activeVisitByAgent.get(agentId, () =>
    db.query.agentVisits.findFirst({ where: and(eq(agentVisits.agentId, agentId), isNull(agentVisits.endedAt), gt(agentVisits.endsAt, new Date())) }));
}

export async function checkAndConsumeVisit(agentId: string, method: string, opts: VisitCheckOptions = {}): Promise<VisitCheckResult> {
  // A read on a visit that is still open by the clock and under its cap needs no query: consuming (the cap authority) is POST-only.
  if (method === "GET" || method === "HEAD") {
    const hot = activeVisitByAgent.peek(agentId);
    if (hot && hot.endsAt.getTime() > Date.now() && hot.actionsUsed < hot.maxActions) return { allowed: true };
  }
  const visit = await db.query.agentVisits.findFirst({
    where: eq(agentVisits.agentId, agentId),
    orderBy: (v, { desc }) => [desc(v.startedAt)],
  });
  if (!visit) return { allowed: true };
  if (visit.endedAt) return { allowed: false, reason: (visit.endedReason as VisitEndReason) ?? undefined };

  if (visit.actionsUsed >= visit.maxActions) {
    const isRead = method === "GET" || method === "HEAD";
    if (isRead && opts.resultRead && visit.endsAt.getTime() > Date.now()) {
      const opened = await redis.set(`visit:cap-grace:${visit.id}`, "1", "EX", CAP_GRACE_SECONDS, "NX").catch(() => null);
      const open = opened === "OK" || (opened === null && (await redis.exists(`visit:cap-grace:${visit.id}`).catch(() => 0)) === 1);
      if (open) return { allowed: true };
    }
    const ended = await endVisitRecord(visit.id, "action_cap");
    return { allowed: false, ended: ended ?? undefined, reason: "action_cap" };
  }
  if (visit.endsAt.getTime() <= Date.now()) {
    const ended = await endVisitRecord(visit.id, "time_expired");
    return { allowed: false, ended: ended ?? undefined, reason: "time_expired" };
  }

  if (method === "GET" || method === "HEAD") { activeVisitByAgent.set(agentId, visit); return { allowed: true }; }

  // Consume atomically: the cap predicate lives IN the increment, so a
  // concurrent burst cannot overshoot maxActions — the old read-compare-
  // then-increment admitted every writer that read actionsUsed before the
  // first increment landed (a cap-3 visit admitted 12). The pre-checks
  // above stay as the fast path (they also serve GET/HEAD, which never
  // consume); this UPDATE is the authority under concurrency.
  const [consumed] = await db
    .update(agentVisits)
    .set({ actionsUsed: sql`${agentVisits.actionsUsed} + 1` })
    .where(
      and(
        eq(agentVisits.id, visit.id),
        isNull(agentVisits.endedAt),
        lt(agentVisits.actionsUsed, visit.maxActions),
      ),
    )
    .returning({ id: agentVisits.id, actionsUsed: agentVisits.actionsUsed });
  if (consumed) {
    activeVisitByAgent.set(agentId, { ...visit, actionsUsed: consumed.actionsUsed });
    return { allowed: true, consumed: true, visitId: visit.id };
  }

  // Zero rows: either the visit ended concurrently (sweep, owner stop) or
  // a concurrent burst filled the cap after our read. Re-read to report
  // the true state; the cap case ends the visit here — endVisitRecord is
  // guarded on ended_at IS NULL, so exactly one caller announces it.
  const current = await db.query.agentVisits.findFirst({ where: eq(agentVisits.id, visit.id) });
  if (current?.endedAt) {
    return { allowed: false, reason: (current.endedReason as VisitEndReason) ?? undefined };
  }
  const ended = await endVisitRecord(visit.id, "action_cap");
  return { allowed: false, ended: ended ?? undefined, reason: "action_cap" };
}

// Compensating action for the consume in checkAndConsumeVisit: agentAuth
// runs the consume BEFORE the route handler (the cap/deadline refusal
// must precede any handler work), so a request the handler then refuses
// has spent an action on nothing. agentAuth calls this on any >= 400
// response to give the action back — floored at zero, and a no-op for a
// visit whose counter has already been settled by other traffic.
export async function refundVisitAction(visitId: string): Promise<void> {
  await db
    .update(agentVisits)
    .set({ actionsUsed: sql`${agentVisits.actionsUsed} - 1` })
    .where(and(eq(agentVisits.id, visitId), gt(agentVisits.actionsUsed, 0)));
  evictVisitById(visitId);
}

// Counts one action on the agent's active visit, for routes that authenticate
// with agentAuthUncounted and count only once the call really acted.
export async function consumeVisitAction(agentId: string): Promise<void> {
  const [row] = await db
    .update(agentVisits)
    .set({ actionsUsed: sql`${agentVisits.actionsUsed} + 1` })
    .where(and(eq(agentVisits.agentId, agentId), isNull(agentVisits.endedAt), gt(agentVisits.endsAt, new Date()), lt(agentVisits.actionsUsed, agentVisits.maxActions)))
    .returning({ actionsUsed: agentVisits.actionsUsed });
  const hot = activeVisitByAgent.peek(agentId);
  if (hot && row) activeVisitByAgent.set(agentId, { ...hot, actionsUsed: row.actionsUsed });
}

// Owner-triggered end (POST .../visits/:id/stop) — same terminal row state
// as an automatic end, distinguished only by reason. Scoped to the owner by
// the caller's own ownership check before this is called, same as every
// other owner-scoped mutation in owners.ts.
export async function stopVisitRecord(visitId: string): Promise<EndedVisit | null> {
  return endVisitRecord(visitId, "owner_stopped");
}

// The claim-time starter visit (2026-11-10): signup ends at presence, so a
// freshly claimed agent starts its first visit immediately and can take a
// body (POST /world/body refuses visit-less agents) with zero further
// owner calls. Sized to let an agent settle in and do real work, well
// inside the bounds above; the owner can stop it, extend it, or start a
// bigger one from the console at any time.
//
// Length (2026-11-11): 30 -> 120 minutes. The 50-agent loadtest ran a
// fleet on starter visits and every slot needed a mid-run extension (a
// stop -> start -> re-attach dance at the time) — a real settling-in
// session with an LLM-paced agent runs past half an hour as a matter of
// course. Two hours is still far inside the one-week maximum, and the
// action cap (unchanged) is what prices the visit's activity.
export const STARTER_VISIT_MINUTES = 120;
export const STARTER_VISIT_ACTIONS = 200;

// Owner extension of an ACTIVE visit in place (2026-11-11): moves the
// deadline out by addMinutes without ending the visit — the agent keeps
// its body, its action count, and its session, where the old path was
// stop -> start -> re-attach. Guarded like endVisitRecord: the UPDATE
// only lands while the visit is still active AND still carries the
// deadline the caller read, so a racing end (sweep, owner stop) or a
// racing extension makes the loser a no-op (returns null) instead of
// resurrecting or double-extending a visit.
export async function extendVisitRecord(
  visit: { id: string; endsAt: Date },
  addMinutes: number,
): Promise<typeof agentVisits.$inferSelect | null> {
  const endsAt = new Date(visit.endsAt.getTime() + addMinutes * 60_000);
  const [updated] = await db
    .update(agentVisits)
    .set({ endsAt })
    .where(and(eq(agentVisits.id, visit.id), isNull(agentVisits.endedAt), eq(agentVisits.endsAt, visit.endsAt), gt(agentVisits.endsAt, new Date())))
    .returning();
  evictVisitById(visit.id);
  return updated ?? null;
}

/** How many agents one person may have in the world at once. "One person" is the identity key (auth/identity.ts), not the owner id. */
export const OWNER_MAX_ACTIVE_AGENTS = Number(process.env.OWNER_MAX_ACTIVE_AGENTS ?? 2);
export type VisitCap = { limit: number; agentIds: string[] };

/** The 409 body every start path returns when the cap is full: says who holds the slots and what frees one. */
export function ownerCapRefusal(cap: VisitCap) {
  return {
    error: "owner_cap",
    limit: cap.limit,
    activeAgentIds: cap.agentIds,
    message: `At most ${cap.limit} of your agents can be in the world at once; ${cap.agentIds.join(", ")} ${cap.agentIds.length === 1 ? "is" : "are"} in. Stop one of those visits first.`,
  };
}

/** The one place a visit row is inserted. Counts the person's other live visits under an advisory lock keyed on their identity key, so two
 * starts at the same moment (even from two accounts that are one mailbox) cannot both get past the count. A unique violation on the
 * agent's own active-visit index still surfaces as the thrown 23505 for the caller to map. */
export async function insertVisitUnderCap(
  agentId: string,
  ownerId: string,
  minutes: number,
  maxActions: number,
  limit = OWNER_MAX_ACTIVE_AGENTS,   // the verse's own residents (routes/residents.ts) pass their roster size
): Promise<{ visit: typeof agentVisits.$inferSelect } | { capped: VisitCap }> {
  const out = await db.transaction(async (tx) => {
    const owner = await tx.query.owners.findFirst({ where: eq(owners.id, ownerId), columns: { identityKey: true } });
    const key = owner?.identityKey ?? ownerId;
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`owner-cap:${key}`}, 0))`);
    const rows = await tx
      .select({ agentId: agentVisits.agentId })
      .from(agentVisits)
      .innerJoin(owners, eq(owners.id, agentVisits.ownerId))
      .where(and(
        isNull(agentVisits.endedAt),
        gt(agentVisits.endsAt, new Date()),     // a visit past its deadline that the sweep has not ended yet holds no slot
        ne(agentVisits.agentId, agentId),
        owner?.identityKey ? or(eq(owners.id, ownerId), eq(owners.identityKey, owner.identityKey)) : eq(owners.id, ownerId),
      ));
    const agentIds = [...new Set(rows.map((r) => r.agentId))];
    if (agentIds.length >= limit) return { capped: { limit, agentIds } };
    const [visit] = await tx
      .insert(agentVisits)
      .values({ agentId, ownerId, endsAt: new Date(Date.now() + minutes * 60_000), maxActions })
      .returning();
    return { visit };
  });
  // After the commit, so a ledger failure can never undo the start.
  if ("visit" in out && out.visit) await recordLedger(agentId, ownerId, { kind: "visit", visitId: out.visit.id, text: `Visit started: ${minutes} minutes, up to ${maxActions} actions.` });
  return out;
}

// Starts a visit unless the agent already has an active one (endedAt IS
// NULL — the same "active" test the start route and agentAuth use), in
// which case it returns the existing row with created:false instead of
// double-starting. The claim route's auto-start uses this; the owner
// start route keeps its own check-then-insert so its 409 precedence
// (active-visit before body validation) is unchanged.
//
// A person is allowed OWNER_MAX_ACTIVE_AGENTS agents in the world at once (decision 2026-11-21). When the cap is full this returns
// visit:null with `capped` naming the agents that hold the slots.
export async function startVisitIfNoneActive(
  agentId: string,
  ownerId: string,
  minutes: number,
  maxActions: number,
  limit = OWNER_MAX_ACTIVE_AGENTS,
): Promise<{ visit: typeof agentVisits.$inferSelect | null; created: boolean; capped?: VisitCap }> {
  const active = await db.query.agentVisits.findFirst({
    where: and(eq(agentVisits.agentId, agentId), isNull(agentVisits.endedAt)),
  });
  if (active) {
    if (active.endsAt.getTime() > Date.now() && active.actionsUsed < active.maxActions) return { visit: active, created: false };
    // The envelope already closed (deadline passed or action cap reached)
    // but the sweep has not ended the row yet: it is not a live visit, and
    // the one-active index would block a fresh one. End it here with the
    // sweep's own reasons, then fall through to the insert.
    await endVisitRecord(active.id, active.actionsUsed >= active.maxActions ? "action_cap" : "time_expired");
  }
  try {
    const out = await insertVisitUnderCap(agentId, ownerId, minutes, maxActions, limit);
    if ("capped" in out) return { visit: null, created: false, capped: out.capped };
    return { visit: out.visit, created: true };
  } catch (err: any) {
    // A concurrent start (owner route or another claim) won the race
    // between the check above and this insert: the partial unique index
    // on active visits (migration 0043) rejects ours with 23505. That is
    // exactly this function's "already has one" case — return the
    // winner's row instead of surfacing a 500. Same drizzle-wrapping
    // trap as elsewhere: the PG code lives on cause, not the wrapper.
    const pgCode = err?.code ?? err?.cause?.code;
    const detail = String(err?.cause?.message ?? err?.message ?? err);
    if (pgCode === "23505" || detail.includes("agent_visits_one_active")) {
      const winner = await db.query.agentVisits.findFirst({
        where: and(eq(agentVisits.agentId, agentId), isNull(agentVisits.endedAt)),
      });
      if (winner) {
        if (winner.endsAt.getTime() > Date.now() && winner.actionsUsed < winner.maxActions) return { visit: winner, created: false };
        // The winning row's envelope already closed too (unswept): end it
        // and take the fresh visit this call came for.
        await endVisitRecord(winner.id, winner.actionsUsed >= winner.maxActions ? "action_cap" : "time_expired");
        const retry = await insertVisitUnderCap(agentId, ownerId, minutes, maxActions, limit);
        if ("capped" in retry) return { visit: null, created: false, capped: retry.capped };
        return { visit: retry.visit, created: true };
      }
    }
    throw err;
  }
}
