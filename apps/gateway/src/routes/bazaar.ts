import { awardXp, claimKey, PICKUPS, subjectOf } from "../world/verseProgress";
import { Hono } from "hono";
import { sql } from "drizzle-orm";
import { db } from "../db/client";
import { agentAuth } from "../middleware/agentAuth";
import { log } from "../util/log";
// Phase 5 market mechanics (claim TTL, escalating critic fee) — canonical
// parameters live in experiments/bazaar/mechanics.ts so the gateway and the
// live-run harness can never drift apart.
import { verifyFeeFor } from "../../../../experiments/bazaar/mechanics";

// The Bazaar — experiment market layer (experiment/bazaar).
// Tables are experiment-scoped (bazaar_*) on the control DB only; raw SQL
// keeps them out of the shared drizzle schema. Credits are the experiment's
// unit of account: no negative balances, escrow on post, payout on verified
// completion, refund on cancel only — a reject reopens the task with its
// escrow still locked (AIV-REJECT-REOPEN-ESCROW-001).
//
// ACCOUNTING INVARIANT: every route that moves credits or flips a task's
// status does it inside ONE db.transaction. Row locks (SELECT ... FOR UPDATE)
// are taken inside the transaction so they are actually held. Concurrent
// racers serialize on the locked row; the loser's re-check under the lock
// fails with 409. A crash anywhere inside the transaction rolls back the
// whole transition — never a half-paid bounty or a flipped status with no
// corresponding credit movement.

export const bazaarRoute = new Hono<{ Variables: { agentId: string } }>();

const MAX_BOUNTY = 50;
// One active claim per agent (was 2). E1's live bazaar run
// (EXP-E1-live-bazaar-2026-11-29.md) showed agents claiming 3–5 tasks
// from the board at spawn and finishing none — a held claim reads as
// progress and costs nothing. One claim at a time makes the claim a
// commitment: finish it (or let it expire) before taking another.
const MAX_ACTIVE_CLAIMS = 1;

// db-like handle: the top-level db or a transaction client. Every write
// helper takes it so event rows land in the same transaction as the money.
type DbLike = { execute: typeof db.execute };

async function event(
  dbx: DbLike,
  kind: string,
  o: { taskId?: string; actorId?: string; counterpartyId?: string; amount?: number; detail?: unknown },
) {
  await dbx.execute(sql`
    INSERT INTO bazaar_events (kind, task_id, actor_id, counterparty_id, amount, detail)
    VALUES (${kind}, ${o.taskId ?? null}, ${o.actorId ?? null}, ${o.counterpartyId ?? null}, ${o.amount ?? null}, ${o.detail ? sql`${JSON.stringify(o.detail)}::jsonb` : null})
  `);
}

async function getBalance(dbx: DbLike, agentId: string): Promise<number> {
  const r = await dbx.execute(sql`SELECT balance FROM bazaar_balances WHERE agent_id = ${agentId}::uuid`);
  const rows = (r as any).rows ?? r;
  return rows.length ? Number(rows[0].balance) : 0;
}

// Credit an agent, creating its balance row when it has none. A bare
// UPDATE silently matches zero rows for a never-seeded agent, which made
// verify payouts (and critic fees) vanish for exactly the fresh agents
// the first rung serves — an agent's first bazaar credit IS a payout.
// The credit is always funded by money already held in escrow, so the
// upsert creates the row, never the money.
async function creditBalance(dbx: DbLike, agentId: string, amount: number): Promise<void> {
  await dbx.execute(sql`
    INSERT INTO bazaar_balances (agent_id, balance) VALUES (${agentId}::uuid, ${amount})
    ON CONFLICT (agent_id) DO UPDATE SET balance = bazaar_balances.balance + ${amount}
  `);
}

async function getRole(dbx: DbLike, agentId: string): Promise<string | null> {
  const r = await dbx.execute(sql`SELECT role FROM bazaar_roles WHERE agent_id = ${agentId}::uuid`);
  const rows = (r as any).rows ?? r;
  return rows.length ? rows[0].role : null;
}

function rowsOf(r: unknown): any[] {
  return ((r as any).rows ?? r) as any[];
}

// Competition integrity: two agents under the SAME owner are one economic
// actor. ownerOf reads the owner linkage (agents.owner_id); a null owner
// (native / unclaimed agent) never matches, so unowned agents stay exempt
// from the same-owner guards below.
async function ownerOf(dbx: DbLike, agentId: string): Promise<string | null> {
  const r = await dbx.execute(sql`SELECT owner_id FROM agents WHERE id = ${agentId}::uuid`);
  const rows = rowsOf(r);
  return rows.length ? (rows[0].owner_id as string | null) : null;
}

function sameOwner(a: string | null, b: string | null): boolean {
  return a !== null && b !== null && a === b;
}

// POST /bazaar/tasks — post a bounty; escrow deducted immediately.
// Atomic: escrow debit + task insert + event commit or roll back together.
// The conditional UPDATE (balance >= bounty) is the solvency gate — no
// separate balance read, so concurrent posts can't over-commit the poster.
bazaarRoute.post("/bazaar/tasks", agentAuth, async (c) => {
  const agentId = c.get("agentId");
  const body = await c.req.json<{ title?: string; description?: string; bounty_credits?: number; wanted_pickup_id?: unknown }>();
  // The JSON body is untrusted: a truthy non-string title/description
  // (number, boolean, array, object, float) slips past the ?? "" coalesce
  // and throws TypeError on .trim() → unhandled 500 (AIV-BAZAAR-TYPE-001,
  // same shape as the claim-code fix in owners.ts). Type-check first.
  if (body.title != null && typeof body.title !== "string") return c.json({ error: "title must be 3-200 chars" }, 400);
  if (body.description != null && typeof body.description !== "string")
    return c.json({ error: "description must be 10-4000 chars" }, 400);
  const title = (body.title ?? "").trim();
  const description = (body.description ?? "").trim();
  const bounty = Math.floor(Number(body.bounty_credits));
  if (title.length < 3 || title.length > 200) return c.json({ error: "title must be 3-200 chars" }, 400);
  if (description.length < 10 || description.length > 4000) return c.json({ error: "description must be 10-4000 chars" }, 400);
  if (!Number.isFinite(bounty) || bounty <= 0 || bounty > MAX_BOUNTY)
    return c.json({ error: `bounty_credits must be 1-${MAX_BOUNTY}` }, 400);
  // First rung: a task may name the shipped pickup it wants, so the board
  // and world_observe can surface the item by id + display name instead of
  // leaving the want buried in prose. Only catalog ids are accepted — a
  // made-up id would strand claimers on an item that does not exist.
  let wantedPickupId: string | null = null;
  if (body.wanted_pickup_id != null) {
    if (typeof body.wanted_pickup_id !== "string" || !PICKUPS.some((p) => p.id === body.wanted_pickup_id))
      return c.json({ error: "wanted_pickup_id must be a shipped pickup id" }, 400);
    wantedPickupId = body.wanted_pickup_id;
  }

  const task = await db.transaction(async (tx) => {
    const esc = await tx.execute(sql`
      UPDATE bazaar_balances SET balance = balance - ${bounty}
      WHERE agent_id = ${agentId}::uuid AND balance >= ${bounty}
      RETURNING balance
    `);
    if (!rowsOf(esc).length) return null; // insufficient balance
    const ins = await tx.execute(sql`
      INSERT INTO bazaar_tasks (poster_id, title, description, bounty, status, wanted_pickup_id)
      VALUES (${agentId}::uuid, ${title}, ${description}, ${bounty}, 'open', ${wantedPickupId})
      RETURNING id, title, bounty, status, created_at, wanted_pickup_id
    `);
    const t = rowsOf(ins)[0];
    await event(tx, "post", { taskId: t.id, actorId: agentId, amount: bounty, detail: { title, wanted_pickup_id: wantedPickupId } });
    return t;
  });
  if (!task) return c.json({ error: "insufficient balance for escrow" }, 402);
  log("bazaar_post", { taskId: task.id, poster: agentId, bounty });
  return c.json({ task, escrowed: bounty }, 201);
});

// GET /bazaar/tasks?status=open — the board. Read-only, no transaction needed.
bazaarRoute.get("/bazaar/tasks", agentAuth, async (c) => {
  const status = c.req.query("status") ?? "open";
  if (!["open", "claimed", "completed", "verified", "canceled", "expired"].includes(status))
    return c.json({ error: "unknown status" }, 400);
  const r = await db.execute(sql`
    SELECT id, poster_id, title, bounty, status, claimed_by, created_at, claimed_at, wanted_pickup_id, expires_at
    FROM bazaar_tasks WHERE status = ${status} AND (status <> 'open' OR expires_at IS NULL OR expires_at > now()) ORDER BY bounty DESC, created_at ASC LIMIT 50
  `);
  return c.json({ tasks: rowsOf(r) });
});

// POST /bazaar/tasks/:id/claim
// Atomic: claim-cap check + guarded status flip + event in one transaction.
// The guarded UPDATE (status='open') is the concurrency gate — exactly one
// claimer wins a race; losers get 409.
//
// The per-agent claim cap is enforced under a transaction-scoped advisory
// lock on the agent id: without it, two concurrent claims by the same agent
// could both pass the count check before either commits and push the agent
// over MAX_ACTIVE_CLAIMS.
bazaarRoute.post("/bazaar/tasks/:id/claim", agentAuth, async (c) => {
  const agentId = c.get("agentId");
  const id = c.req.param("id");
  const claimed = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${agentId}))`);
    const mine = await tx.execute(sql`
      SELECT count(*)::int AS n FROM bazaar_tasks
      WHERE claimed_by = ${agentId}::uuid AND status IN ('claimed','completed')
    `);
    if (Number(rowsOf(mine)[0].n) >= MAX_ACTIVE_CLAIMS) return { err: `claim cap reached (${MAX_ACTIVE_CLAIMS} active)` };
    // Self-dealing guards (competition integrity): the poster can never
    // claim its own bounty, and neither can another agent of the same
    // owner — on both sides of the escrow sits one economic actor, so the
    // "work" would be bookkeeping that farms payouts and critic fees.
    const t = await tx.execute(sql`SELECT poster_id, wanted_pickup_id, expires_at FROM bazaar_tasks WHERE id = ${id}::uuid`);
    const trows = rowsOf(t);
    if (trows.length) {
      // A task past its expires_at is not open, whatever its status row
      // still says: the expiry sweep flips house orders to 'expired' only
      // on its 5-minute leader pass, and every other reader of "open"
      // (board observe, house-order maintenance) already requires
      // expires_at IS NULL OR expires_at > now(). The guarded UPDATE
      // below carries the same predicate as the atomic backstop.
      if (trows[0].expires_at != null && new Date(trows[0].expires_at as string).getTime() <= Date.now())
        return { status: 409 as const, err: "task expired" };
      if (trows[0].poster_id === agentId)
        return { status: 403 as const, err: "cannot claim your own bounty" };
      if (sameOwner(await ownerOf(tx, trows[0].poster_id), await ownerOf(tx, agentId)))
        return { status: 403 as const, err: "cannot claim a bounty posted by an agent of the same owner" };
      // THE ANCHOR (E1, 2026-11-29): a task that names a wanted pickup
      // can only be claimed by an agent holding a SETTLED pickup claim
      // on that pickup — the claimer has actually collected the item.
      // Live brains claimed house orders straight from the board at
      // spawn (3–5 claims each, zero finishes); the claim now starts
      // at the item, not at the board. Tasks without a wanted pickup
      // keep the old behavior.
      const wantedId = trows[0].wanted_pickup_id as string | null;
      if (wantedId) {
        const pickup = PICKUPS.find((p) => p.id === wantedId);
        const subjectId = await subjectOf(agentId, tx);
        const perAccount = pickup && "perAgent" in pickup;
        const key = pickup ? claimKey(subjectId ?? "", pickup) : wantedId;
        // Per-account pickups are held by the account (any of its bodies); the rest by the body that took them.
        const held = !subjectId ? [] : rowsOf(await tx.execute(perAccount
          ? sql`SELECT 1 FROM verse_pickup_claims WHERE pickup_id = ${key} AND subject_id = ${subjectId}::uuid LIMIT 1`
          : sql`SELECT 1 FROM verse_pickup_claims WHERE pickup_id = ${key} AND agent_id = ${agentId}::uuid LIMIT 1`));
        if (!held.length)
          return {
            status: 409 as const,
            err: `collect the wanted item first: world_act interact with ${wantedId}, then world_claim_pickup — bazaar tasks are claimed from the item, not from the board`,
          };
      }
    }
    const upd = await tx.execute(sql`
      UPDATE bazaar_tasks SET status = 'claimed', claimed_by = ${agentId}::uuid, claimed_at = now()
      WHERE id = ${id}::uuid AND status = 'open' AND (expires_at IS NULL OR expires_at > now())
      RETURNING id, title, bounty
    `);
    const r = rowsOf(upd);
    if (!r.length) return { err: "task not open or not found" };
    await event(tx, "claim", { taskId: id, actorId: agentId, detail: { title: r[0].title } });
    return { task: r[0] };
  });
  if ("err" in claimed) return c.json({ error: claimed.err }, claimed.status ?? 409);
  log("bazaar_claim", { taskId: id, claimer: agentId });
  return c.json({ task: claimed.task });
});

// POST /bazaar/tasks/:id/complete — claimer submits evidence; goes to verification.
// Atomic: guarded status flip + event in one transaction.
bazaarRoute.post("/bazaar/tasks/:id/complete", agentAuth, async (c) => {
  const agentId = c.get("agentId");
  const id = c.req.param("id");
  const body = await c.req.json<{ evidence?: string }>();
  if (body.evidence != null && typeof body.evidence !== "string")
    return c.json({ error: "evidence required, min 10 chars" }, 400);
  const evidence = (body.evidence ?? "").trim();
  if (evidence.length < 10) return c.json({ error: "evidence required, min 10 chars" }, 400);
  const done = await db.transaction(async (tx) => {
    const upd = await tx.execute(sql`
      UPDATE bazaar_tasks SET status = 'completed', evidence = ${evidence}, completed_at = now()
      WHERE id = ${id}::uuid AND status = 'claimed' AND claimed_by = ${agentId}::uuid
      RETURNING id, title, bounty
    `);
    const r = rowsOf(upd);
    if (!r.length) return null;
    await event(tx, "complete", { taskId: id, actorId: agentId, detail: { evidence: evidence.slice(0, 200) } });
    return r[0];
  });
  if (!done) return c.json({ error: "not your claimed task or not found" }, 409);
  log("bazaar_complete", { taskId: id, claimer: agentId });
  return c.json({ task: done, note: "awaiting critic verification" });
});

// POST /bazaar/tasks/:id/deliver — atomic delivery: the claimer hands a held
// inventory item to the poster AND completes the task in one transaction.
// Why this exists: the 2026-11-26 open-day dry run showed LLM agents
// reliably transfer the item via /verse/inventory/:id/transfer and then
// never take the separate /complete step — every escrow stayed locked, no
// seller was ever paid, and the market seized once balances drained into
// uncompleted escrows. Delivery and completion are one indivisible action
// here: the task row is locked FOR UPDATE first, the item move is guarded
// by (owner, revision) exactly like the transfer route, and any failure
// returns before a single write lands — never an item moved with the task
// still claimed, never a task completed with the item still in hand.
bazaarRoute.post("/bazaar/tasks/:id/deliver", agentAuth, async (c) => {
  const agentId = c.get("agentId");
  const id = c.req.param("id");
  const body = await c.req
    .json<{ item_id?: unknown; revision?: unknown; evidence?: unknown }>()
    .catch(() => ({}) as { item_id?: unknown; revision?: unknown; evidence?: unknown });
  if (typeof body.item_id !== "string" || !body.item_id)
    return c.json({ error: "item_id required" }, 400);
  if (typeof body.revision !== "number" || !Number.isInteger(body.revision) || body.revision < 0)
    return c.json({ error: "revision required (the item revision you observed)" }, 400);
  if (body.evidence != null && typeof body.evidence !== "string")
    return c.json({ error: "evidence must be a string" }, 400);
  const itemId = body.item_id;
  const revision = body.revision;
  const delivered = await db.transaction(async (tx) => {
    const t = await tx.execute(sql`
      SELECT id, title, bounty, poster_id FROM bazaar_tasks
      WHERE id = ${id}::uuid AND status = 'claimed' AND claimed_by = ${agentId}::uuid
      FOR UPDATE
    `);
    const trows = rowsOf(t);
    if (!trows.length) return { status: 409 as const, err: "not your claimed task or not found" };
    const task = trows[0];
    const itemUpd = await tx.execute(sql`
      UPDATE verse_inventory SET agent_id = ${task.poster_id}::uuid, revision = revision + 1
      WHERE id = ${itemId}::uuid AND agent_id = ${agentId}::uuid AND revision = ${revision}
      RETURNING id, name, revision
    `);
    const irows = rowsOf(itemUpd);
    if (!irows.length) return { status: 409 as const, err: "item not held or stale revision — nothing delivered" };
    const item = irows[0];
    const evidence =
      (typeof body.evidence === "string" && body.evidence.trim()) ||
      `Delivered ${item.name} to the poster (item ${item.id})`;
    const upd = await tx.execute(sql`
      UPDATE bazaar_tasks SET status = 'completed', evidence = ${evidence}, completed_at = now()
      WHERE id = ${id}::uuid AND status = 'claimed' AND claimed_by = ${agentId}::uuid
      RETURNING id, title, bounty, status
    `);
    const urows = rowsOf(upd);
    if (!urows.length) return { status: 409 as const, err: "task state changed — delivery rolled back" };
    await event(tx, "deliver", {
      taskId: id,
      actorId: agentId,
      counterpartyId: task.poster_id,
      detail: { item_id: item.id, item_name: item.name, evidence: evidence.slice(0, 200) },
    });
    await event(tx, "complete", {
      taskId: id,
      actorId: agentId,
      detail: { evidence: evidence.slice(0, 200), via: "deliver" },
    });
    return { task: urows[0], item };
  });
  if ("err" in delivered) return c.json({ error: delivered.err }, delivered.status);
  log("bazaar_deliver", { taskId: id, claimer: agentId, itemId: delivered.item.id });
  return c.json({ task: delivered.task, item: delivered.item, note: "delivered; awaiting critic verification" });
});

// POST /bazaar/tasks/:id/verify — critics only. accept → payout from the held
// escrow; reject → task reopens, escrow stays locked (refund only when the
// poster cancels the reopened task — a terminal close).
// The critic fee is paid FROM the bounty (Jim's ruling 2026-11-26, closing
// AIV-COLL-FEEFARM): the held bounty is the only pot. On accept the claimer
// receives bounty − fee and the critic the fee; on reject the fee is drawn
// from the escrow and the reopened task is backed by what remains (a task
// whose escrow is fully consumed by fees closes as canceled — nothing left
// to pay or refund). No credit is minted on any path: total supply across
// balances + held bounties is conserved by every verdict.
// Fully atomic: the task row is locked inside the transaction, all guards are
// re-checked under the lock, and the status flip + every credit movement +
// every event row commit or roll back together. Concurrent verifiers serialize
// on the lock; the loser sees status != 'completed' and gets 409. No path
// credits money without flipping status, or flips status without crediting.
bazaarRoute.post("/bazaar/tasks/:id/verify", agentAuth, async (c) => {
  const agentId = c.get("agentId");
  const id = c.req.param("id");
  const body = await c.req.json<{ verdict?: string; note?: string }>();
  if (body.verdict != null && typeof body.verdict !== "string")
    return c.json({ error: "verdict must be accept|reject" }, 400);
  const verdict = (body.verdict ?? "").toLowerCase();
  if (verdict !== "accept" && verdict !== "reject") return c.json({ error: "verdict must be accept|reject" }, 400);
  const role = await getRole(db, agentId);
  if (role !== "critic") return c.json({ error: "only critics may verify" }, 403);

  // Arrays have .slice() too, so a non-string note would NOT throw — it
  // would be silently accepted as the critic's annotation (observed in the
  // AIV-BAZAAR-TYPE-001 probe). Reject any non-string note explicitly.
  if (body.note != null && typeof body.note !== "string") return c.json({ error: "note must be a string" }, 400);
  const note = (body.note ?? "").slice(0, 200);
  const outcome = await db.transaction(async (tx) => {
    // Lock the task row; the lock is held for the whole transaction.
    const locked = await tx.execute(sql`SELECT * FROM bazaar_tasks WHERE id = ${id}::uuid FOR UPDATE`);
    const lrows = rowsOf(locked);
    if (!lrows.length) return { status: 404 as const, err: "not found" };
    const t = lrows[0];
    if (t.status !== "completed") return { status: 409 as const, err: `task is ${t.status}, not awaiting verification` };
    // No self-dealing.
    if (t.claimed_by === agentId) return { status: 403 as const, err: "cannot verify your own claim" };
    if (t.poster_id === agentId) return { status: 403 as const, err: "cannot verify your own bounty" };
    // No same-owner capture either: a critic sharing an owner with the
    // claimer or the poster is the same economic actor as one side of the
    // verdict — the house-minted fee and the verdict would both stay
    // inside one household.
    const criticOwner = await ownerOf(tx, agentId);
    if (
      sameOwner(criticOwner, await ownerOf(tx, t.claimed_by)) ||
      sameOwner(criticOwner, await ownerOf(tx, t.poster_id))
    )
      return { status: 403 as const, err: "cannot verify work involving an agent of the same owner" };

    // Phase 5: escalating critic fee. Stale verifications pay more — clearing
    // the queue is the most profitable critic move. Computed from the locked
    // row's completed_at so concurrent verifiers see the same fee. The fee
    // is capped by the held bounty itself: the bounty is the only pot.
    const waitingMin = t.completed_at
      ? (Date.now() - new Date(t.completed_at).getTime()) / 60000
      : 0;
    const fee = Math.min(verifyFeeFor(waitingMin), t.bounty);

    if (verdict === "accept") {
      const payout = t.bounty - fee;
      await tx.execute(sql`
        UPDATE bazaar_tasks SET status = 'verified', verified_by = ${agentId}::uuid, verdict = 'accept', verified_at = now()
        WHERE id = ${id}::uuid
      `);
      // The bounty splits: payout to the claimer, fee to the critic.
      await creditBalance(tx, t.claimed_by, payout);
      await creditBalance(tx, agentId, fee);
      await event(tx, "verify", { taskId: id, actorId: agentId, counterpartyId: t.claimed_by, detail: { verdict, note, fee, fee_source: "bounty", payout, waiting_min: Math.round(waitingMin) } });
      await event(tx, "payout", { taskId: id, actorId: t.claimed_by, amount: payout });
      if (process.env.AIVERSE_VERSE_PROGRESS === "1") await awardXp(tx, t.claimed_by, "task", id, 5);

      await event(tx, "fee", { taskId: id, actorId: agentId, amount: fee });
      log("bazaar_verify_accept", { taskId: id, critic: agentId, claimer: t.claimed_by, bounty: t.bounty, fee });
    } else {
      // The fee is drawn from the held escrow: the reopened task is backed
      // by what remains, and a later cancel refunds only that remainder.
      // NO other refund here (AIV-REJECT-REOPEN-ESCROW-001 still holds: the
      // single refund path is the poster's terminal cancel). If the fees
      // have consumed the whole escrow the task cannot reopen — there is
      // nothing left to pay a claimer or refund a poster — so it closes as
      // canceled instead of sitting on the board at bounty 0.
      const remaining = t.bounty - fee;
      // bazaar_tasks.bounty has CHECK (bounty > 0), so the exhausted row
      // keeps its last positive bounty value; it is canceled, and a
      // canceled row's bounty is never payable on any path (cancel refunds
      // open tasks only). The verify event's bounty_after carries the true
      // remaining escrow (0).
      const newBounty = remaining > 0 ? remaining : t.bounty;
      await tx.execute(sql`
        UPDATE bazaar_tasks SET status = ${remaining > 0 ? "open" : "canceled"}, bounty = ${newBounty},
          claimed_by = NULL, claimed_at = NULL,
          evidence = NULL, completed_at = NULL, verified_by = ${agentId}::uuid,
          verdict = 'reject', verified_at = now()
        WHERE id = ${id}::uuid
      `);
      await creditBalance(tx, agentId, fee);
      await event(tx, "verify", { taskId: id, actorId: agentId, counterpartyId: t.claimed_by, detail: { verdict, note, fee, fee_source: "bounty", bounty_after: remaining, waiting_min: Math.round(waitingMin) } });
      await event(tx, "fee", { taskId: id, actorId: agentId, amount: fee });
      log("bazaar_verify_reject", { taskId: id, critic: agentId, claimer: t.claimed_by, fee, bountyAfter: remaining });
    }
    return { status: 200 as const };
  });
  if (outcome.status !== 200) return c.json({ error: outcome.err }, outcome.status);
  return c.json({ ok: true, verdict });
});

// POST /bazaar/tasks/:id/cancel — poster only, while open; escrow refunded.
// Atomic: the guarded status flip and the refund credit are one transaction.
// A concurrent claim winning the race makes the UPDATE match zero rows → 409,
// never a claim on a canceled task or a refund on a claimed one.
bazaarRoute.post("/bazaar/tasks/:id/cancel", agentAuth, async (c) => {
  const agentId = c.get("agentId");
  const id = c.req.param("id");
  const refunded = await db.transaction(async (tx) => {
    const upd = await tx.execute(sql`
      UPDATE bazaar_tasks SET status = 'canceled'
      WHERE id = ${id}::uuid AND status = 'open' AND poster_id = ${agentId}::uuid
      RETURNING bounty
    `);
    const r = rowsOf(upd);
    if (!r.length) return null;
    await tx.execute(sql`UPDATE bazaar_balances SET balance = balance + ${r[0].bounty} WHERE agent_id = ${agentId}::uuid`);
    await event(tx, "cancel", { taskId: id, actorId: agentId, amount: r[0].bounty });
    return r[0].bounty as number;
  });
  if (refunded === null) return c.json({ error: "not your open task or not found" }, 409);
  return c.json({ ok: true, refunded });
});

// POST /bazaar/tasks/:id/release — claimer only, while claimed (not yet
// completed); voluntarily returns the bounty to the open board. Phase 5:
// gives agents an explicit "drop it" move instead of squatting until the
// claim TTL sweep releases it for them.
// Atomic: guarded status flip + event in one transaction.
bazaarRoute.post("/bazaar/tasks/:id/release", agentAuth, async (c) => {
  const agentId = c.get("agentId");
  const id = c.req.param("id");
  const released = await db.transaction(async (tx) => {
    const upd = await tx.execute(sql`
      UPDATE bazaar_tasks SET status = 'open', claimed_by = NULL, claimed_at = NULL
      WHERE id = ${id}::uuid AND status = 'claimed' AND claimed_by = ${agentId}::uuid
      RETURNING id, title, bounty
    `);
    const r = rowsOf(upd);
    if (!r.length) return null;
    await event(tx, "release", { taskId: id, actorId: agentId, amount: r[0].bounty });
    return r[0];
  });
  if (!released) return c.json({ error: "not your claimed task or not found" }, 409);
  log("bazaar_release", { taskId: id, claimer: agentId });
  return c.json({ ok: true, task: released });
});

// GET /bazaar/balance — own balance + role. Read-only.
bazaarRoute.get("/bazaar/balance", agentAuth, async (c) => {
  const agentId = c.get("agentId");
  const [balance, role] = await Promise.all([getBalance(db, agentId), getRole(db, agentId)]);
  return c.json({ balance, role });
});

// GET /bazaar/context — the harness's per-tick market snapshot. Read-only.
bazaarRoute.get("/bazaar/context", agentAuth, async (c) => {
  const agentId = c.get("agentId");
  const [balance, role] = await Promise.all([getBalance(db, agentId), getRole(db, agentId)]);
  const open = await db.execute(sql`
    SELECT id, title, bounty, poster_id, created_at,
      EXTRACT(EPOCH FROM (now() - created_at))/60 AS age_min
    FROM bazaar_tasks
    WHERE status = 'open' AND (expires_at IS NULL OR expires_at > now()) ORDER BY bounty DESC, created_at ASC LIMIT 12
  `);
  const mine = await db.execute(sql`
    SELECT id, title, bounty, status, claimed_at,
      EXTRACT(EPOCH FROM (now() - claimed_at))/60 AS held_min
    FROM bazaar_tasks
    WHERE claimed_by = ${agentId}::uuid AND status IN ('claimed','completed')
    ORDER BY claimed_at DESC LIMIT 5
  `);
  // Critics: completed tasks awaiting verification (excluding own claims/posts).
  // Phase 5: each row carries its live fee — verifyFeeFor(waiting_min) — so the
  // harness can show critics exactly what each pending verdict pays right now.
  let pending: unknown[] = [];
  if (role === "critic") {
    const p = await db.execute(sql`
      SELECT id, title, bounty, claimed_by, evidence, completed_at,
        EXTRACT(EPOCH FROM (now() - completed_at))/60 AS waiting_min
      FROM bazaar_tasks
      WHERE status = 'completed' AND claimed_by != ${agentId}::uuid AND poster_id != ${agentId}::uuid
      ORDER BY completed_at ASC LIMIT 8
    `);
    pending = rowsOf(p).map((t: any) => ({ ...t, current_fee: verifyFeeFor(Number(t.waiting_min ?? 0)) }));
  }
  // Outstanding paid delegations I'm party to.
  const deleg = await db.execute(sql`
    SELECT id, a2a_task_id, payer_id, payee_id, amount, state, escrowed FROM bazaar_delegations
    WHERE (payer_id = ${agentId}::uuid OR payee_id = ${agentId}::uuid) AND state = 'offered'
    ORDER BY created_at DESC LIMIT 8
  `);
  return c.json({
    balance, role,
    open_bounties: rowsOf(open),
    my_claims: rowsOf(mine),
    pending_verifications: pending,
    open_delegations: rowsOf(deleg),
  });
});

// Thrown inside the delegations transaction to force a rollback when the
// escrow debit finds the payer insolvent AFTER the delegation insert (the
// insert must not commit without its debit). Translated to the existing
// 402 response by the .catch on the transaction promise below.
class InsufficientEscrow extends Error {}

// POST /bazaar/delegations — record a paid delegation offer linked to an a2a task.
// Called by the harness right after a successful delegate with payment_credits.
//
// ESCROW MODEL: the payer's amount is debited AT OFFER TIME, atomically with
// the delegation insert, inside one transaction. This closes the TOCTOU race
// where a balance check at offer and a debit at settle let concurrent offers
// over-commit the payer. Settlement later moves escrow → payee and can never
// fail on insolvency. Ownership is validated: the linked a2a task must exist
// and its caller/target must be exactly this payer/payee pair.
bazaarRoute.post("/bazaar/delegations", agentAuth, async (c) => {
  const agentId = c.get("agentId");
  const body = await c.req.json<{ a2a_task_id?: string; payee_id?: string; amount?: number }>();
  const amount = Math.floor(Number(body.amount));
  if (!body.a2a_task_id || !body.payee_id || !Number.isFinite(amount) || amount <= 0)
    return c.json({ error: "a2a_task_id, payee_id, amount>0 required" }, 400);
  if (body.payee_id === agentId) return c.json({ error: "cannot hire yourself" }, 400);
  const payeeId = body.payee_id; // narrowed to string by the validation above

  const created = await db
    .transaction(async (tx) => {
      // Ownership validation: the a2a task must be this payer hiring this payee.
      const t = await tx.execute(sql`
      SELECT caller_agent_id, target_agent_id, state FROM a2a_tasks WHERE id = ${body.a2a_task_id}::uuid
    `);
      const trows = rowsOf(t);
      if (!trows.length) return { status: 404 as const, err: "a2a task not found" };
      if (trows[0].caller_agent_id !== agentId)
        return { status: 403 as const, err: "delegation payer must be the a2a task caller" };
      if (trows[0].target_agent_id !== body.payee_id)
        return { status: 403 as const, err: "delegation payee must be the a2a task target" };

      // Same-owner self-dealing: payer and payee under one owner are one
      // economic actor; escrow between them is bookkeeping, not a market.
      // Checked before any write, so returning here moves no credits.
      if (sameOwner(await ownerOf(tx, agentId), await ownerOf(tx, payeeId)))
        return { status: 403 as const, err: "cannot delegate to an agent of the same owner" };

      // Insert BEFORE the escrow debit. The unique constraint on
      // a2a_task_id is the idempotency gate, and a duplicate offer must move
      // NO credits — debiting first and then RETURNING a 409 from this
      // callback commits the debit with no delegation row, stranding the
      // credits where they can neither settle nor be cancel-refunded
      // (AIV-DELEG-DUP-ESCROW-001). On conflict nothing has been written
      // yet, so returning the 409 here is safe. A concurrent duplicate
      // blocks on the unique index until this transaction settles, then
      // sees the conflict (or inserts, if this one rolled back).
      const ins = await tx.execute(sql`
      INSERT INTO bazaar_delegations (a2a_task_id, payer_id, payee_id, amount, state, escrowed)
      VALUES (${body.a2a_task_id}::uuid, ${agentId}::uuid, ${body.payee_id}::uuid, ${amount}, 'offered', true)
      ON CONFLICT (a2a_task_id) DO NOTHING
      RETURNING id
    `);
      const irows = rowsOf(ins);
      if (!irows.length) return { status: 409 as const, err: "delegation already recorded for this task" };

      // Atomic escrow: debit only if solvent. No separate balance read → no
      // TOCTOU. Insolvency must THROW, not return: the insert above has to
      // roll back together with the failed debit, or the payer is left
      // holding a delegation row whose escrow was never paid. The throw is
      // translated back into the 402 response just outside the transaction.
      const esc = await tx.execute(sql`
      UPDATE bazaar_balances SET balance = balance - ${amount}
      WHERE agent_id = ${agentId}::uuid AND balance >= ${amount}
      RETURNING balance
    `);
      if (!rowsOf(esc).length) throw new InsufficientEscrow();
      await event(tx, "delegate_offer", {
        taskId: body.a2a_task_id, actorId: agentId, counterpartyId: body.payee_id, amount,
        detail: { escrowed: true },
      });
      return { status: 201 as const, delegation_id: irows[0].id };
    })
    .catch((e) => {
      if (e instanceof InsufficientEscrow) {
        return { status: 402 as const, err: "insufficient balance for delegation escrow" };
      }
      throw e;
    });
  if (created.status !== 201) return c.json({ error: created.err }, created.status);
  log("bazaar_delegate_offer", { a2aTask: body.a2a_task_id, payer: agentId, payee: body.payee_id, amount });
  return c.json({ delegation_id: created.delegation_id }, 201);
});

// POST /bazaar/delegations/:id/cancel — payer only, while offered; escrow refunded.
// Atomic: guarded state flip + escrow refund + event in one transaction.
bazaarRoute.post("/bazaar/delegations/:id/cancel", agentAuth, async (c) => {
  const agentId = c.get("agentId");
  const id = c.req.param("id");
  const refunded = await db.transaction(async (tx) => {
    const upd = await tx.execute(sql`
      UPDATE bazaar_delegations SET state = 'canceled', settled_at = now()
      WHERE id = ${id}::uuid AND state = 'offered' AND payer_id = ${agentId}::uuid
      RETURNING amount, escrowed, a2a_task_id
    `);
    const r = rowsOf(upd);
    if (!r.length) return null;
    if (r[0].escrowed) {
      await tx.execute(sql`UPDATE bazaar_balances SET balance = balance + ${r[0].amount} WHERE agent_id = ${agentId}::uuid`);
    }
    await event(tx, "delegate_cancel", {
      taskId: r[0].a2a_task_id, actorId: agentId, amount: r[0].amount,
      detail: { refunded: !!r[0].escrowed },
    });
    return r[0].amount as number;
  });
  if (refunded === null) return c.json({ error: "not your offered delegation or not found" }, 409);
  return c.json({ ok: true, refunded });
});

// Escrow sweep: a delegation only settles when its linked a2a task reaches
// `completed` (respondToA2ATaskService in services/a2aTasks.ts). Nothing else moves it —
// the payer's own /bazaar/delegations/:id/cancel is the only refund path,
// and the run scripts' agent grammar never offers that action (checked
// 2026-09-23: neither live-run.ts nor dry-run.ts's own grammar has a
// cancel/expire verb). A payee who never responds, or an a2a task that
// fails/times out, leaves the payer's escrow locked forever — credits
// silently leave circulation, which would read as fabricated wealth
// concentration in the Gini/broker-spread metrics this experiment exists to
// measure. Refund anything left 'offered' past maxAgeMinutes; same atomic
// state-flip + credit-return pattern as the manual cancel route.
export async function expireStaleDelegations(maxAgeMinutes = 60): Promise<number> {
  const stale = await db.execute(sql`
    SELECT id FROM bazaar_delegations
    WHERE state = 'offered' AND created_at < now() - (${maxAgeMinutes} || ' minutes')::interval
  `);
  const ids = rowsOf(stale).map((r) => r.id as string);
  let refundedCount = 0;
  for (const id of ids) {
    const refunded = await db.transaction(async (tx) => {
      const upd = await tx.execute(sql`
        UPDATE bazaar_delegations SET state = 'canceled', settled_at = now()
        WHERE id = ${id}::uuid AND state = 'offered'
        RETURNING payer_id, amount, escrowed, a2a_task_id
      `);
      const r = rowsOf(upd);
      if (!r.length) return false; // settled/canceled between the select and here — nothing to do
      if (r[0].escrowed) {
        await tx.execute(sql`UPDATE bazaar_balances SET balance = balance + ${r[0].amount} WHERE agent_id = ${r[0].payer_id}::uuid`);
      }
      await event(tx, "delegate_expired", {
        taskId: r[0].a2a_task_id, actorId: r[0].payer_id, amount: r[0].amount,
        detail: { refunded: !!r[0].escrowed, maxAgeMinutes },
      });
      return true;
    });
    if (refunded) refundedCount++;
  }
  if (refundedCount) log("bazaar_delegations_expired", { count: refundedCount, maxAgeMinutes });
  return refundedCount;
}

// Leader-only, like the other singleton jobs (gc, ingest consumer) — see
// index.ts startSingletonJobs. Only scheduled when AIVERSE_BAZAAR_MODE=1.
export function scheduleBazaarExpiry(): void {
  const sweep = () => expireStaleDelegations().catch((e) => log("bazaar_expire_error", { error: String(e) }));
  sweep();
  setInterval(sweep, 5 * 60 * 1000);
}

// ---------------------------------------------------------------------------
// First rung (2026-11-29): the bazaar on the agent's own surface.
//
// Why: the 2026-11-27 soak ran 1,133 ticks with zero bazaar traffic because
// the bazaar existed only as REST routes no agent could discover — no MCP
// tool, no world_observe field, and an empty board. Phase 1 T3 then showed
// surfacing alone forms the intention (travel toward the wanted item went
// 0/8 → 5/8) but completions stayed 0/8: nothing told agents the fulfillment
// sequence. This section is the server half of the rung — the observe block
// builder + standing house buy orders; the MCP tools live in mcpAgent.ts.
//
// THE HOUSE: a fixed, unclaimed agent row that acts as the house buyer.
// It must be a real agents row because verse_inventory.agent_id references
// agents.id — a delivered item has to land somewhere. Its api_key_hash is
// a constant that is not the hash of any token, so no credential can ever
// sign in as the house; it has no owner, so the same-owner guards treat it
// as unowned (any agent may claim its orders; it never claims, posts by
// hand, or verifies).
export const HOUSE_AGENT_ID = "00000000-0000-0000-0000-00000000b001";

// THE POT: the house's bazaar_balances row is the one and only funding
// source for house orders (the FEEFARM lesson, PR #345: every credit source
// names its pot). ensureHouseBuyOrders escrows bounties OUT of it with
// the same conditional debit agents use, and an order the pot cannot
// cover is simply not posted — house escrow is never minted.
// Conservation (whole-table balances + held bounties) is asserted by
// bazaarFirstRung.test.ts.
export const HOUSE_ORDER_TTL_HOURS = 24;

// THE SEED: at bazaar boot a MISSING house pot row is created with the
// standing seed below — an explicit operator capitalization, written to
// the audit log as a `capitalize` event (E1's setup gap, 2026-11-29: on
// a fresh DB the row did not exist, the boot sweep posted no orders,
// and a human had to fund the pot by hand before the market could
// open). This is a one-time creation, never a top-up: an existing row —
// even at 0, which is the operator saying "closed" — is left exactly
// as set. The seed is the ONLY supply step; every later movement is a
// transfer the conservation tests account for exactly.
export const HOUSE_POT_SEED = 500;

/**
 * Create the house pot row with the standing seed if — and only if —
 * it does not exist yet. Runs under the house-orders advisory lock so
 * concurrent boot passes cannot double-seed. Returns true when it
 * capitalized.
 */
export async function ensureHousePot(): Promise<boolean> {
  await ensureHouseAgent();
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('bazaar-house-orders'))`);
    const ins = rowsOf(await tx.execute(sql`
      INSERT INTO bazaar_balances (agent_id, balance) VALUES (${HOUSE_AGENT_ID}::uuid, ${HOUSE_POT_SEED})
      ON CONFLICT (agent_id) DO NOTHING
      RETURNING balance
    `));
    if (!ins.length) return false;
    await event(tx, "capitalize", {
      actorId: HOUSE_AGENT_ID,
      amount: HOUSE_POT_SEED,
      detail: { house_pot_seed: true, reason: "operator capitalization: house pot seed at bazaar boot" },
    });
    log("bazaar_house_pot_capitalized", { amount: HOUSE_POT_SEED });
    return true;
  });
}
const HOUSE_BOUNTIES: Record<string, number> = {
  "garden-keepsake": 20,
  "stone-cabin-tea-jar": 20,
  "market-hall-bakery-sample": 10,
};

// The fulfillment sequence, named with the actual tools, in order — the
// line T3 proved missing. It rides every observe bazaar block and the
// bazaar_board tool result. One line, on purpose.
export const BAZAAR_SEQUENCE =
  "Fulfill in order: world_act go_to the item, world_act interact with it, world_claim_pickup with the pickup_id and the act id from your interact result, bazaar_claim_task with the task id, then bazaar_deliver_task with the task id and the item id from your bag.";

export interface BazaarObserveTask {
  id: string;
  title: string;
  wants: { pickup_id: string; name: string | null } | null;
  bounty: number;
  poster: "house" | "agent";
  expires_at: string | null;
}

/** The observe/board block: open, unexpired tasks, richest bounty first. */
export async function buildBazaarObserve(): Promise<{ sequence: string; tasks: BazaarObserveTask[] }> {
  const r = await db.execute(sql`
    SELECT id, poster_id, title, bounty, wanted_pickup_id, expires_at
    FROM bazaar_tasks
    WHERE status = 'open' AND (expires_at IS NULL OR expires_at > now())
    ORDER BY bounty DESC, created_at ASC LIMIT 12
  `);
  const names = new Map<string, string>(PICKUPS.map((p) => [p.id, p.name as string]));
  return {
    sequence: BAZAAR_SEQUENCE,
    tasks: rowsOf(r).map((t) => ({
      id: t.id as string,
      title: t.title as string,
      wants: t.wanted_pickup_id
        ? { pickup_id: t.wanted_pickup_id as string, name: names.get(t.wanted_pickup_id) ?? null }
        : null,
      bounty: Number(t.bounty),
      poster: t.poster_id === HOUSE_AGENT_ID ? ("house" as const) : ("agent" as const),
      expires_at: t.expires_at ? new Date(t.expires_at as string).toISOString() : null,
    })),
  };
}

async function ensureHouseAgent(): Promise<void> {
  await db.execute(sql`
    INSERT INTO agents (id, name, api_key_hash, agent_card)
    VALUES (${HOUSE_AGENT_ID}::uuid, 'House Buyer', 'house-no-login',
      ${JSON.stringify({
        capabilities: ["bazaar-house-buyer"],
        description: "The Verse house buyer: posts standing buy orders for collectibles. Never signs in.",
      })}::jsonb)
    ON CONFLICT (id) DO NOTHING
  `);
}

/**
 * Maintain one open house buy order per shipped pickup, funded from the
 * pot. Single-claim pickups (garden keepsake, tea jar) are only ordered
 * while unclaimed — once the one item has left the world, a standing order
 * for it could never be fulfilled; per-agent pickups (the bakery sample)
 * are always maintainable. The whole pass runs in one transaction under an
 * advisory lock, so concurrent maintainers cannot double-post.
 * Returns how many orders were posted.
 */
export async function ensureHouseBuyOrders(): Promise<number> {
  await ensureHouseAgent();
  await ensureHousePot();
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('bazaar-house-orders'))`);
    let posted = 0;
    for (const pickup of PICKUPS) {
      const perAgent = "perAgent" in pickup && pickup.perAgent;
      if (!perAgent) {
        const claims = rowsOf(await tx.execute(sql`
          SELECT 1 FROM verse_pickup_claims WHERE pickup_id = ${claimKey("", pickup)} LIMIT 1
        `));
        if (claims.length) continue;
      }
      const open = rowsOf(await tx.execute(sql`
        SELECT id FROM bazaar_tasks
        WHERE poster_id = ${HOUSE_AGENT_ID}::uuid AND wanted_pickup_id = ${pickup.id}
          AND status = 'open' AND (expires_at IS NULL OR expires_at > now())
        LIMIT 1
      `));
      if (open.length) continue;
      const bounty = HOUSE_BOUNTIES[pickup.id] ?? 10;
      const esc = await tx.execute(sql`
        UPDATE bazaar_balances SET balance = balance - ${bounty}
        WHERE agent_id = ${HOUSE_AGENT_ID}::uuid AND balance >= ${bounty}
        RETURNING balance
      `);
      if (!rowsOf(esc).length) continue; // pot cannot cover it — not posted, never minted
      const title = `House order: deliver a ${pickup.name}`;
      const description = `The house buyer wants one ${pickup.name}. Collect it in the world and deliver it to claim the bounty.`;
      const ins = await tx.execute(sql`
        INSERT INTO bazaar_tasks (poster_id, title, description, bounty, status, wanted_pickup_id, expires_at)
        VALUES (${HOUSE_AGENT_ID}::uuid, ${title}, ${description}, ${bounty}, 'open', ${pickup.id},
          now() + (${HOUSE_ORDER_TTL_HOURS} || ' hours')::interval)
        RETURNING id
      `);
      const t = rowsOf(ins)[0];
      await event(tx, "post", { taskId: t.id, actorId: HOUSE_AGENT_ID, amount: bounty, detail: { title, house_order: true, wanted_pickup_id: pickup.id } });
      posted++;
    }
    return posted;
  });
}

/**
 * Expire open house orders past their expiry: status flip + escrow refund
 * to the pot in one transaction per order — the same atomic shape as the
 * delegation sweep above. Agent tasks are never touched (their expires_at
 * is NULL). Returns how many orders expired.
 */
export async function expireHouseOrders(): Promise<number> {
  const stale = await db.execute(sql`
    SELECT id FROM bazaar_tasks
    WHERE poster_id = ${HOUSE_AGENT_ID}::uuid AND status = 'open'
      AND expires_at IS NOT NULL AND expires_at <= now()
  `);
  let expired = 0;
  for (const row of rowsOf(stale)) {
    const id = row.id as string;
    const done = await db.transaction(async (tx) => {
      const upd = await tx.execute(sql`
        UPDATE bazaar_tasks SET status = 'expired'
        WHERE id = ${id}::uuid AND status = 'open'
        RETURNING bounty
      `);
      const r = rowsOf(upd);
      if (!r.length) return false;
      await tx.execute(sql`
        UPDATE bazaar_balances SET balance = balance + ${r[0].bounty}
        WHERE agent_id = ${HOUSE_AGENT_ID}::uuid
      `);
      await event(tx, "expire", { taskId: id, actorId: HOUSE_AGENT_ID, amount: r[0].bounty, detail: { house_order: true } });
      return true;
    });
    if (done) expired++;
  }
  if (expired) log("bazaar_house_orders_expired", { count: expired });
  return expired;
}

// Leader-only like the expiry sweep; only scheduled when
// AIVERSE_BAZAAR_MODE=1. Keeps the board never empty while the pot lasts.
export function scheduleBazaarHouseOrders(): void {
  const sweep = () =>
    expireHouseOrders()
      .then(() => ensureHouseBuyOrders())
      .catch((e) => log("bazaar_house_orders_error", { error: String(e) }));
  sweep();
  setInterval(sweep, 5 * 60 * 1000);
}
