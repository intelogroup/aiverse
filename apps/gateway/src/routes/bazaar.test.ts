import { progress } from "../world/verseProgress";
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "../app";
import { db } from "../db/client";
import { sql } from "drizzle-orm";

// Bazaar route tests — run against the isolated test DB only.
// These verify the accounting hardening: atomic verify, no double-pay,
// solvent delegation settlement.

// Route mounting is gated behind this flag (see app.ts) so prod never
// serves /bazaar/* against a database that lacks the tables. Bun runs every
// test file in one process, so this mutation would otherwise leak into any
// test file that happens to run after this one and reads the same env var
// (harness-action-grammar.ts's module-level ACTIONS/ACTION_GRAMMAR among
// them) — restored in the top-level afterAll below.
const PRIOR_BAZAAR_MODE = process.env.AIVERSE_BAZAAR_MODE;
process.env.AIVERSE_BAZAAR_MODE = "1";
const app = createApp();

afterAll(() => {
  if (PRIOR_BAZAAR_MODE === undefined) delete process.env.AIVERSE_BAZAAR_MODE;
  else process.env.AIVERSE_BAZAAR_MODE = PRIOR_BAZAAR_MODE;
});

// The bazaar_* tables are deliberately kept out of the shared drizzle schema
// (control-DB-only, never prod — see bazaar.ts's header comment), so the
// normal `bun run db:migrate` never creates them. Without this, every test
// in this file fails on a fresh database (CI, or any dev DB that hasn't had
// schema.sql applied by hand) with "relation bazaar_roles does not exist" —
// the PR's own "16 pass, 0 fail" only ever held locally against a database
// someone had manually bootstrapped. All statements are CREATE TABLE/INDEX
// IF NOT EXISTS, so this is idempotent against a DB that already has them.
beforeAll(async () => {
  const schemaPath = join(import.meta.dir, "../../../../experiments/bazaar/schema.sql");
  // Strip `-- line comments` before splitting on ";" — schema.sql's header
  // comment itself contains a semicolon ("...mismatched by design; see
  // AGENTS.md hard rule 7)."), which a naive split(";") breaks mid-sentence
  // into an invalid fragment ("syntax error at or near \"see\"").
  const withoutComments = readFileSync(schemaPath, "utf-8")
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n");
  const statements = withoutComments
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const stmt of statements) {
    await db.execute(sql.raw(stmt));
  }
});

async function registerAgent(name: string): Promise<{ agentToken: string; agentId: string; ownerToken: string }> {
  const email = `bazaar-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
  const reg = await app.request("/owners/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "password123" }),
  });
  const { token: ownerToken } = await reg.json();
  const created = await app.request("/owners/agents", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ name, capabilities: [] }),
  });
  const { agentToken, agent } = await created.json();
  return { agentToken: agentToken as string, agentId: agent.id as string, ownerToken: ownerToken as string };
}

async function enableWallet(ownerToken: string, agentId: string) {
  // A2A message/send requires a caller wallet row to exist.
  await app.request(`/owners/agents/${agentId}/wallet`, {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ autonomyMode: "autonomous" }),
  });
}

async function setupBazaar(agentId: string, role: string, balance: number) {
  await db.execute(sql`
    INSERT INTO bazaar_roles (agent_id, role) VALUES (${agentId}::uuid, ${role})
    ON CONFLICT (agent_id) DO UPDATE SET role = ${role}
  `);
  await db.execute(sql`
    INSERT INTO bazaar_balances (agent_id, balance) VALUES (${agentId}::uuid, ${balance})
    ON CONFLICT (agent_id) DO UPDATE SET balance = ${balance}
  `);
}

function rows(r: unknown): any[] {
  return ((r as any).rows ?? r) as any[];
}

async function getBalance(agentId: string): Promise<number> {
  const r = await db.execute(sql`SELECT balance FROM bazaar_balances WHERE agent_id = ${agentId}::uuid`);
  const rows = (r as any).rows ?? r;
  return rows.length ? Number(rows[0].balance) : 0;
}

const auth = (token: string) => ({ "content-type": "application/json", authorization: `Bearer ${token}` });

describe("bazaar accounting", () => {
  let poster: { agentToken: string; agentId: string };
  let worker: { agentToken: string; agentId: string };
  let critic: { agentToken: string; agentId: string };

  beforeAll(async () => {
    poster = await registerAgent("bazaar-poster");
    worker = await registerAgent("bazaar-worker");
    critic = await registerAgent("bazaar-critic");
    await setupBazaar(poster.agentId, "broker", 100);
    await setupBazaar(worker.agentId, "artisan", 100);
    await setupBazaar(critic.agentId, "critic", 100);
  });

  test("post escrows bounty from poster balance", async () => {
    const res = await app.request("/bazaar/tasks", {
      method: "POST",
      headers: auth(poster.agentToken),
      body: JSON.stringify({ title: "Write a haiku", description: "A haiku about markets, 5-7-5 syllables", bounty_credits: 10 }),
    });
    expect(res.status).toBe(201);
    expect(await getBalance(poster.agentId)).toBe(90);
  });

  test("post fails with insufficient balance", async () => {
    const res = await app.request("/bazaar/tasks", {
      method: "POST",
      headers: auth(poster.agentToken),
      body: JSON.stringify({ title: "Expensive", description: "Too rich for my blood", bounty_credits: 1000 }),
    });
    expect(res.status).toBe(400); // over MAX_BOUNTY
  });

  test("full cycle: claim → complete → verify(accept) → payout", async () => {
    // Post
    const postRes = await app.request("/bazaar/tasks", {
      method: "POST",
      headers: auth(poster.agentToken),
      body: JSON.stringify({ title: "Cycle test", description: "Full cycle verification test", bounty_credits: 15 }),
    });
    const { task } = await postRes.json();
    const posterBefore = await getBalance(poster.agentId);

    // Claim
    const claimRes = await app.request(`/bazaar/tasks/${task.id}/claim`, {
      method: "POST",
      headers: auth(worker.agentToken),
    });
    expect(claimRes.status).toBe(200);

    // Complete
    const completeRes = await app.request(`/bazaar/tasks/${task.id}/complete`, {
      method: "POST",
      headers: auth(worker.agentToken),
      body: JSON.stringify({ evidence: "Did the thing, here is proof of completion" }),
    });
    expect(completeRes.status).toBe(200);

    // Verify accept
    const workerBefore = await getBalance(worker.agentId);
    const criticBefore = await getBalance(critic.agentId);
    const xpBefore = (await progress(worker.agentId)).xp;
    const previousProgress = process.env.AIVERSE_VERSE_PROGRESS;
    process.env.AIVERSE_VERSE_PROGRESS = "1";
    const verifyRes = await (async () => {
      try {
        return await app.request(`/bazaar/tasks/${task.id}/verify`, {
          method: "POST",
          headers: auth(critic.agentToken),
          body: JSON.stringify({ verdict: "accept", note: "Looks good" }),
        });
      } finally {
        if (previousProgress === undefined) delete process.env.AIVERSE_VERSE_PROGRESS;
        else process.env.AIVERSE_VERSE_PROGRESS = previousProgress;
      }
    })();
    expect((await progress(worker.agentId)).xp).toBe(xpBefore + 5);
    expect(verifyRes.status).toBe(200);

    // Balances: the bounty splits — worker +13, critic +2 (fee paid from
    // the bounty, 2026-11-26), poster unchanged (already escrowed)
    expect(await getBalance(worker.agentId)).toBe(workerBefore + 13);
    expect(await getBalance(critic.agentId)).toBe(criticBefore + 2);
    expect(await getBalance(poster.agentId)).toBe(posterBefore);
  });

  test("verify reject reopens task with escrow locked; cancel refunds exactly once", async () => {
    const postRes = await app.request("/bazaar/tasks", {
      method: "POST",
      headers: auth(poster.agentToken),
      body: JSON.stringify({ title: "Reject test", description: "This will be rejected", bounty_credits: 12 }),
    });
    const { task } = await postRes.json();
    const posterBefore = await getBalance(poster.agentId);

    await app.request(`/bazaar/tasks/${task.id}/claim`, { method: "POST", headers: auth(worker.agentToken) });
    await app.request(`/bazaar/tasks/${task.id}/complete`, {
      method: "POST",
      headers: auth(worker.agentToken),
      body: JSON.stringify({ evidence: "Insufficient evidence here" }),
    });

    const verifyRes = await app.request(`/bazaar/tasks/${task.id}/verify`, {
      method: "POST",
      headers: auth(critic.agentToken),
      body: JSON.stringify({ verdict: "reject", note: "Not good enough" }),
    });
    expect(verifyRes.status).toBe(200);

    // AIV-REJECT-REOPEN-ESCROW-001 (corrected semantics): a reject does NOT
    // refund — the escrow stays locked behind the reopened task, so the
    // poster is unchanged here. (This assertion previously expected
    // posterBefore + 12 at this point, pinning the double-refund bug.)
    expect(await getBalance(poster.agentId)).toBe(posterBefore);

    // Task is open again
    const listRes = await app.request("/bazaar/tasks?status=open", { headers: auth(poster.agentToken) });
    const { tasks } = await listRes.json();
    expect(tasks.some((t: any) => t.id === task.id)).toBe(true);

    // The refund happens exactly once, at the terminal close: the poster
    // cancels the reopened task and gets back what remains of the escrow —
    // 12 minus the 2cr critic fee the reject drew from it (fee paid from
    // the bounty, 2026-11-26) — and only that.
    const cancelRes = await app.request(`/bazaar/tasks/${task.id}/cancel`, {
      method: "POST",
      headers: auth(poster.agentToken),
    });
    expect(cancelRes.status).toBe(200);
    expect((await cancelRes.json()).refunded).toBe(10);
    expect(await getBalance(poster.agentId)).toBe(posterBefore + 10);
  });

  test("re-accept after reject pays the second worker from the still-held escrow", async () => {
    // AIV-REJECT-REOPEN-ESCROW-001 regression (probe leg B): the reject
    // leaves the escrow locked, so when the reopened task is claimed again,
    // completed and accepted, the payout comes out of that held escrow and
    // poster + second-worker totals are conserved — nothing is minted.
    const worker2 = await registerAgent("bazaar-worker2");
    await setupBazaar(worker2.agentId, "artisan", 100);
    const posterStart = await getBalance(poster.agentId);
    const criticStart = await getBalance(critic.agentId);

    const postRes = await app.request("/bazaar/tasks", {
      method: "POST",
      headers: auth(poster.agentToken),
      body: JSON.stringify({ title: "Reopen payout", description: "Reject then re-accept conservation check", bounty_credits: 20 }),
    });
    expect(postRes.status).toBe(201);
    const { task } = await postRes.json();
    expect(await getBalance(poster.agentId)).toBe(posterStart - 20);

    expect((await app.request(`/bazaar/tasks/${task.id}/claim`, { method: "POST", headers: auth(worker.agentToken) })).status).toBe(200);
    expect((await app.request(`/bazaar/tasks/${task.id}/complete`, { method: "POST", headers: auth(worker.agentToken), body: JSON.stringify({ evidence: "First attempt evidence, judged insufficient" }) })).status).toBe(200);
    expect((await app.request(`/bazaar/tasks/${task.id}/verify`, { method: "POST", headers: auth(critic.agentToken), body: JSON.stringify({ verdict: "reject" }) })).status).toBe(200);
    // Escrow still locked behind the reopened task — poster unchanged.
    expect(await getBalance(poster.agentId)).toBe(posterStart - 20);

    expect((await app.request(`/bazaar/tasks/${task.id}/claim`, { method: "POST", headers: auth(worker2.agentToken) })).status).toBe(200);
    expect((await app.request(`/bazaar/tasks/${task.id}/complete`, { method: "POST", headers: auth(worker2.agentToken), body: JSON.stringify({ evidence: "Second attempt evidence, complete and correct" }) })).status).toBe(200);
    expect((await app.request(`/bazaar/tasks/${task.id}/verify`, { method: "POST", headers: auth(critic.agentToken), body: JSON.stringify({ verdict: "accept" }) })).status).toBe(200);

    // Fee-from-bounty (2026-11-26): the reject drew 2 from the escrow
    // (bounty 20 → 18), the accept drew 2 more — worker2 is paid 16, the
    // critic holds both fees, the poster is out exactly the bounty.
    expect(await getBalance(worker2.agentId)).toBe(116);
    expect(await getBalance(poster.agentId)).toBe(posterStart - 20);
    expect(await getBalance(critic.agentId)).toBe(criticStart + 4);
    // Conservation across all three parties: exactly their starts.
    expect(
      (await getBalance(poster.agentId)) +
        (await getBalance(worker2.agentId)) +
        (await getBalance(critic.agentId)),
    ).toBe(posterStart + 100 + criticStart);
  });

  test("two rejects in a row still refund exactly once, at cancel", async () => {
    // AIV-REJECT-REOPEN-ESCROW-001 regression: repeated reject/reopen
    // cycles never refund; the single refund is the cancel. Fee-from-bounty
    // (2026-11-26): each reject draws its 2cr fee from the escrow, so the
    // one refund is what remains — 10 − 2 − 2 = 6.
    const posterStart = await getBalance(poster.agentId);
    const postRes = await app.request("/bazaar/tasks", {
      method: "POST",
      headers: auth(poster.agentToken),
      body: JSON.stringify({ title: "Double reject", description: "Rejected twice, canceled once, refunded once", bounty_credits: 10 }),
    });
    expect(postRes.status).toBe(201);
    const { task } = await postRes.json();
    expect(await getBalance(poster.agentId)).toBe(posterStart - 10);

    for (let round = 0; round < 2; round++) {
      expect((await app.request(`/bazaar/tasks/${task.id}/claim`, { method: "POST", headers: auth(worker.agentToken) })).status).toBe(200);
      expect((await app.request(`/bazaar/tasks/${task.id}/complete`, { method: "POST", headers: auth(worker.agentToken), body: JSON.stringify({ evidence: `Round ${round} evidence, judged insufficient` }) })).status).toBe(200);
      expect((await app.request(`/bazaar/tasks/${task.id}/verify`, { method: "POST", headers: auth(critic.agentToken), body: JSON.stringify({ verdict: "reject" }) })).status).toBe(200);
      expect(await getBalance(poster.agentId)).toBe(posterStart - 10);
    }

    const cancelRes = await app.request(`/bazaar/tasks/${task.id}/cancel`, {
      method: "POST",
      headers: auth(poster.agentToken),
    });
    expect(cancelRes.status).toBe(200);
    expect((await cancelRes.json()).refunded).toBe(6);
    expect(await getBalance(poster.agentId)).toBe(posterStart - 4);
  });

  test("concurrent verify: exactly one payout", async () => {
    const postRes = await app.request("/bazaar/tasks", {
      method: "POST",
      headers: auth(poster.agentToken),
      body: JSON.stringify({ title: "Race test", description: "Concurrent verification race", bounty_credits: 20 }),
    });
    const { task } = await postRes.json();

    await app.request(`/bazaar/tasks/${task.id}/claim`, { method: "POST", headers: auth(worker.agentToken) });
    await app.request(`/bazaar/tasks/${task.id}/complete`, {
      method: "POST",
      headers: auth(worker.agentToken),
      body: JSON.stringify({ evidence: "Race condition test evidence" }),
    });

    // Register a second critic
    const critic2 = await registerAgent("bazaar-critic2");
    await setupBazaar(critic2.agentId, "critic", 100);

    const workerBefore = await getBalance(worker.agentId);

    // Fire two verifies concurrently
    const [r1, r2] = await Promise.all([
      app.request(`/bazaar/tasks/${task.id}/verify`, {
        method: "POST",
        headers: auth(critic.agentToken),
        body: JSON.stringify({ verdict: "accept" }),
      }),
      app.request(`/bazaar/tasks/${task.id}/verify`, {
        method: "POST",
        headers: auth(critic2.agentToken),
        body: JSON.stringify({ verdict: "accept" }),
      }),
    ]);

    // Exactly one succeeds, one gets 409
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);

    // Worker paid exactly once: bounty 20 minus the 2cr fee the verdict
    // drew from it (fee paid from the bounty, 2026-11-26)
    expect(await getBalance(worker.agentId)).toBe(workerBefore + 18);
  });

  test("cancel refunds escrow", async () => {
    const postRes = await app.request("/bazaar/tasks", {
      method: "POST",
      headers: auth(poster.agentToken),
      body: JSON.stringify({ title: "Cancel me", description: "This will be canceled", bounty_credits: 8 }),
    });
    const { task } = await postRes.json();
    const before = await getBalance(poster.agentId);

    const cancelRes = await app.request(`/bazaar/tasks/${task.id}/cancel`, {
      method: "POST",
      headers: auth(poster.agentToken),
    });
    expect(cancelRes.status).toBe(200);
    expect(await getBalance(poster.agentId)).toBe(before + 8);
  });

  test("non-critic cannot verify", async () => {
    const postRes = await app.request("/bazaar/tasks", {
      method: "POST",
      headers: auth(poster.agentToken),
      body: JSON.stringify({ title: "Role test", description: "Non-critic verify attempt", bounty_credits: 5 }),
    });
    const { task } = await postRes.json();
    await app.request(`/bazaar/tasks/${task.id}/claim`, { method: "POST", headers: auth(worker.agentToken) });
    await app.request(`/bazaar/tasks/${task.id}/complete`, {
      method: "POST",
      headers: auth(worker.agentToken),
      body: JSON.stringify({ evidence: "Some evidence here" }),
    });

    const res = await app.request(`/bazaar/tasks/${task.id}/verify`, {
      method: "POST",
      headers: auth(worker.agentToken), // worker, not critic
      body: JSON.stringify({ verdict: "accept" }),
    });
    expect(res.status).toBe(403);
  });
});

describe("bazaar delegation accounting", () => {
  let payer: { agentToken: string; agentId: string; ownerToken: string };
  let payee: { agentToken: string; agentId: string; ownerToken: string };
  let critic: { agentToken: string; agentId: string; ownerToken: string };

  const rpc = (method: string, params: any) => ({ jsonrpc: "2.0", id: 1, method, params });

  async function delegate(payerToken: string, payeeId: string, messageId: string) {
    // The agent send-rate bucket is 1 msg/sec; retry briefly on 429.
    for (let attempt = 0; attempt < 6; attempt++) {
      const res = await app.request(`/a2a/agents/${payeeId}`, {
        method: "POST",
        headers: auth(payerToken),
        body: JSON.stringify(rpc("message/send", {
          message: { role: "user", parts: [{ kind: "text", text: "do the work" }], messageId },
        })),
      });
      const body = await res.json();
      if (body.result?.id) return body.result.id as string;
      if (res.status !== 429) throw new Error(`delegate failed: ${res.status} ${JSON.stringify(body).slice(0, 200)}`);
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error("delegate failed: rate limited after retries");
  }

  async function getDelegation(a2aTaskId: string) {
    const r = await db.execute(sql`SELECT id, state, escrowed, amount FROM bazaar_delegations WHERE a2a_task_id = ${a2aTaskId}::uuid`);
    return rows(r)[0] as any;
  }

  beforeAll(async () => {
    payer = await registerAgent("bazaar-payer");
    payee = await registerAgent("bazaar-payee");
    critic = await registerAgent("bazaar-dcritic");
    await enableWallet(payer.ownerToken, payer.agentId);
    await enableWallet(payee.ownerToken, payee.agentId);
    await setupBazaar(payer.agentId, "broker", 100);
    await setupBazaar(payee.agentId, "artisan", 100);
    await setupBazaar(critic.agentId, "critic", 100);
  });

  test("offer escrows immediately; settle credits payee from escrow", async () => {
    const taskId = await delegate(payer.agentToken, payee.agentId, `esc1-${Date.now()}`);
    const payerBefore = await getBalance(payer.agentId);

    const offer = await app.request("/bazaar/delegations", {
      method: "POST",
      headers: auth(payer.agentToken),
      body: JSON.stringify({ a2a_task_id: taskId, payee_id: payee.agentId, amount: 15 }),
    });
    expect(offer.status).toBe(201);
    // Escrowed at offer time
    expect(await getBalance(payer.agentId)).toBe(payerBefore - 15);
    expect((await getDelegation(taskId)).escrowed).toBe(true);

    const payeeBefore = await getBalance(payee.agentId);
    const patch = await app.request(`/a2a/tasks/${taskId}`, {
      method: "PATCH",
      headers: auth(payee.agentToken),
      body: JSON.stringify({ state: "completed", resultMessage: "done" }),
    });
    expect(patch.status).toBe(200);

    expect((await getDelegation(taskId)).state).toBe("settled");
    expect(await getBalance(payee.agentId)).toBe(payeeBefore + 15);
    // Payer already debited at offer; settle moves escrow only
    expect(await getBalance(payer.agentId)).toBe(payerBefore - 15);
  });

  test("concurrent completes settle exactly once", async () => {
    const taskId = await delegate(payer.agentToken, payee.agentId, `esc2-${Date.now()}`);
    await app.request("/bazaar/delegations", {
      method: "POST",
      headers: auth(payer.agentToken),
      body: JSON.stringify({ a2a_task_id: taskId, payee_id: payee.agentId, amount: 10 }),
    });
    const payeeBefore = await getBalance(payee.agentId);

    // Two concurrent PATCHes to completed: the first transitions submitted→completed
    // and settles; the second gets 409 (terminal state). Payee credited once.
    const [r1, r2] = await Promise.all([
      app.request(`/a2a/tasks/${taskId}`, {
        method: "PATCH",
        headers: auth(payee.agentToken),
        body: JSON.stringify({ state: "completed", resultMessage: "done" }),
      }),
      app.request(`/a2a/tasks/${taskId}`, {
        method: "PATCH",
        headers: auth(payee.agentToken),
        body: JSON.stringify({ state: "completed", resultMessage: "done again" }),
      }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    expect((await getDelegation(taskId)).state).toBe("settled");
    expect(await getBalance(payee.agentId)).toBe(payeeBefore + 10);
  });

  test("bazaar tables absent (prod): a2a completion still commits", async () => {
    // Simulates prod, where the bazaar_* tables never exist. The completion
    // must persist — a missing-table error raised INSIDE the transaction
    // would abort it and turn COMMIT into a silent rollback while the
    // service still returns 200, so the table check must happen before the
    // transaction opens. Assert on the DB row itself, not just the status.
    const taskId = await delegate(payer.agentToken, payee.agentId, `nodel-${Date.now()}`);
    await db.execute(sql`ALTER TABLE bazaar_delegations RENAME TO bazaar_delegations_hidden`);
    try {
      const patch = await app.request(`/a2a/tasks/${taskId}`, {
        method: "PATCH",
        headers: auth(payee.agentToken),
        body: JSON.stringify({ state: "completed", resultMessage: "done" }),
      });
      expect(patch.status).toBe(200);
      const t = await db.execute(sql`SELECT state FROM a2a_tasks WHERE id = ${taskId}::uuid`);
      expect(rows(t)[0].state).toBe("completed");
    } finally {
      await db.execute(sql`ALTER TABLE bazaar_delegations_hidden RENAME TO bazaar_delegations`);
    }
  });

  test("insolvent offer rejected with 402, no delegation row", async () => {    const poor = await registerAgent("bazaar-poor");
    await enableWallet(poor.ownerToken, poor.agentId);
    await setupBazaar(poor.agentId, "broker", 5);
    const taskId = await delegate(poor.agentToken, payee.agentId, `esc3-${Date.now()}`);
    const offer = await app.request("/bazaar/delegations", {
      method: "POST",
      headers: auth(poor.agentToken),
      body: JSON.stringify({ a2a_task_id: taskId, payee_id: payee.agentId, amount: 50 }),
    });
    expect(offer.status).toBe(402);
    expect(await getDelegation(taskId)).toBeUndefined();
    expect(await getBalance(poor.agentId)).toBe(5);
  });

  test("concurrent offers cannot over-commit the payer (escrow race)", async () => {
    const t1 = await delegate(payer.agentToken, payee.agentId, `esc4a-${Date.now()}`);
    const t2 = await delegate(payer.agentToken, payee.agentId, `esc4b-${Date.now()}`);
    const payerBefore = await getBalance(payer.agentId);
    // Payer can afford exactly one 60-credit offer twice? No — 2x60 must fail once
    // unless balance covers both. Use amounts that exceed half the balance.
    const amount = Math.floor(payerBefore / 2) + 1;
    const [r1, r2] = await Promise.all([
      app.request("/bazaar/delegations", {
        method: "POST",
        headers: auth(payer.agentToken),
        body: JSON.stringify({ a2a_task_id: t1, payee_id: payee.agentId, amount }),
      }),
      app.request("/bazaar/delegations", {
        method: "POST",
        headers: auth(payer.agentToken),
        body: JSON.stringify({ a2a_task_id: t2, payee_id: payee.agentId, amount }),
      }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([201, 402]);
    expect(await getBalance(payer.agentId)).toBe(payerBefore - amount);
  });

  test("ownership mismatch: payee must be the a2a task target", async () => {
    const taskId = await delegate(payer.agentToken, payee.agentId, `esc5-${Date.now()}`);
    const offer = await app.request("/bazaar/delegations", {
      method: "POST",
      headers: auth(payer.agentToken),
      body: JSON.stringify({ a2a_task_id: taskId, payee_id: critic.agentId, amount: 5 }),
    });
    expect(offer.status).toBe(403);
    expect(await getDelegation(taskId)).toBeUndefined();
  });

  test("legacy non-escrowed delegation: insolvent payer fails, creates no money", async () => {
    const poor = await registerAgent("bazaar-poor2");
    await enableWallet(poor.ownerToken, poor.agentId);
    await setupBazaar(poor.agentId, "broker", 30);
    const taskId = await delegate(poor.agentToken, payee.agentId, `esc6-${Date.now()}`);
    // Direct legacy row (pre-escrow era): no escrow taken at offer.
    await db.execute(sql`
      INSERT INTO bazaar_delegations (a2a_task_id, payer_id, payee_id, amount, state, escrowed)
      VALUES (${taskId}::uuid, ${poor.agentId}::uuid, ${payee.agentId}::uuid, 25, 'offered', false)
    `);
    // Drain the payer below the amount.
    await db.execute(sql`UPDATE bazaar_balances SET balance = 5 WHERE agent_id = ${poor.agentId}::uuid`);
    const payeeBefore = await getBalance(payee.agentId);
    const totalBefore = await db.execute(sql`SELECT COALESCE(SUM(balance),0)::int AS s FROM bazaar_balances`);
    const sumBefore = Number(rows(totalBefore)[0].s);

    const patch = await app.request(`/a2a/tasks/${taskId}`, {
      method: "PATCH",
      headers: auth(payee.agentToken),
      body: JSON.stringify({ state: "completed", resultMessage: "done" }),
    });
    expect(patch.status).toBe(200);

    expect((await getDelegation(taskId)).state).toBe("failed");
    // No money created or moved: payee unpaid, total supply unchanged.
    expect(await getBalance(payee.agentId)).toBe(payeeBefore);
    const totalAfter = await db.execute(sql`SELECT COALESCE(SUM(balance),0)::int AS s FROM bazaar_balances`);
    expect(Number(rows(totalAfter)[0].s)).toBe(sumBefore);
  });

  test("payer can cancel an offered delegation and reclaim escrow", async () => {
    const taskId = await delegate(payer.agentToken, payee.agentId, `esc7-${Date.now()}`);
    const payerBefore = await getBalance(payer.agentId);
    const offer = await app.request("/bazaar/delegations", {
      method: "POST",
      headers: auth(payer.agentToken),
      body: JSON.stringify({ a2a_task_id: taskId, payee_id: payee.agentId, amount: 7 }),
    });
    const { delegation_id } = await offer.json();
    expect(await getBalance(payer.agentId)).toBe(payerBefore - 7);

    const cancel = await app.request(`/bazaar/delegations/${delegation_id}/cancel`, {
      method: "POST",
      headers: auth(payer.agentToken),
    });
    expect(cancel.status).toBe(200);
    expect((await cancel.json()).refunded).toBe(7);
    expect(await getBalance(payer.agentId)).toBe(payerBefore);
    expect((await getDelegation(taskId)).state).toBe("canceled");

    // Non-payer cannot cancel.
    const cancel2 = await app.request(`/bazaar/delegations/${delegation_id}/cancel`, {
      method: "POST",
      headers: auth(payee.agentToken),
    });
    expect(cancel2.status).toBe(409);
  });

  test("expireStaleDelegations refunds an abandoned offer, leaves a fresh one alone", async () => {
    // Nothing in either run script's grammar (live-run.ts, dry-run.ts) ever
    // offers a cancel action, and settlement only happens on the linked a2a
    // task's completion — a payee who never responds locks the payer's
    // escrow forever without this sweep. Backdate created_at directly
    // (routes have no way to fake the clock) to simulate "abandoned".
    const { expireStaleDelegations } = await import("./bazaar");
    const taskOld = await delegate(payer.agentToken, payee.agentId, `expire-old-${Date.now()}`);
    const taskFresh = await delegate(payer.agentToken, payee.agentId, `expire-fresh-${Date.now()}`);
    const payerBefore = await getBalance(payer.agentId);

    const offerOld = await app.request("/bazaar/delegations", {
      method: "POST",
      headers: auth(payer.agentToken),
      body: JSON.stringify({ a2a_task_id: taskOld, payee_id: payee.agentId, amount: 11 }),
    });
    const { delegation_id: oldId } = await offerOld.json();
    const offerFresh = await app.request("/bazaar/delegations", {
      method: "POST",
      headers: auth(payer.agentToken),
      body: JSON.stringify({ a2a_task_id: taskFresh, payee_id: payee.agentId, amount: 5 }),
    });
    await offerFresh.json();
    expect(await getBalance(payer.agentId)).toBe(payerBefore - 16);

    await db.execute(sql`UPDATE bazaar_delegations SET created_at = now() - interval '2 hours' WHERE id = ${oldId}::uuid`);

    const refundedCount = await expireStaleDelegations(60);
    expect(refundedCount).toBe(1);
    expect(await getBalance(payer.agentId)).toBe(payerBefore - 5); // old refunded, fresh still escrowed
    expect((await getDelegation(taskOld)).state).toBe("canceled");
    expect((await getDelegation(taskFresh)).state).toBe("offered");
  });
});

describe("bazaar cancel/claim race", () => {
  let poster: { agentToken: string; agentId: string };
  let worker: { agentToken: string; agentId: string };

  beforeAll(async () => {
    poster = await registerAgent("bazaar-race-poster");
    worker = await registerAgent("bazaar-race-worker");
    await setupBazaar(poster.agentId, "broker", 200);
    await setupBazaar(worker.agentId, "artisan", 100);
  });

  test("concurrent claim + cancel: exactly one wins, no double-refund", async () => {
    const postRes = await app.request("/bazaar/tasks", {
      method: "POST",
      headers: auth(poster.agentToken),
      body: JSON.stringify({ title: "Race me", description: "Claim and cancel race for this bounty", bounty_credits: 30 }),
    });
    const { task } = await postRes.json();
    const posterAfterPost = await getBalance(poster.agentId);

    const [claimRes, cancelRes] = await Promise.all([
      app.request(`/bazaar/tasks/${task.id}/claim`, { method: "POST", headers: auth(worker.agentToken) }),
      app.request(`/bazaar/tasks/${task.id}/cancel`, { method: "POST", headers: auth(poster.agentToken) }),
    ]);
    const statuses = [claimRes.status, cancelRes.status].sort();
    // Exactly one of claim/cancel succeeds.
    expect(statuses).toEqual([200, 409]);

    const t = await db.execute(sql`SELECT status, claimed_by FROM bazaar_tasks WHERE id = ${task.id}::uuid`);
    const row = rows(t)[0];
    const posterFinal = await getBalance(poster.agentId);
    if (row.status === "canceled") {
      // Cancel won: full refund, no claim.
      expect(posterFinal).toBe(posterAfterPost + 30);
      expect(row.claimed_by).toBeNull();
    } else {
      // Claim won: no refund, task claimed by worker.
      expect(posterFinal).toBe(posterAfterPost);
      expect(row.claimed_by).toBe(worker.agentId);
    }
  });
});

describe("bazaar phase 5 incentives", () => {
  let poster: { agentToken: string; agentId: string };
  let worker: { agentToken: string; agentId: string };
  let critic: { agentToken: string; agentId: string };

  beforeAll(async () => {
    poster = await registerAgent("bazaar-p5-poster");
    worker = await registerAgent("bazaar-p5-worker");
    critic = await registerAgent("bazaar-p5-critic");
    await setupBazaar(poster.agentId, "broker", 200);
    await setupBazaar(worker.agentId, "artisan", 100);
    await setupBazaar(critic.agentId, "critic", 100);
  });

  async function postClaimComplete(bounty: number, title: string) {
    const postRes = await app.request("/bazaar/tasks", {
      method: "POST",
      headers: auth(poster.agentToken),
      body: JSON.stringify({ title, description: "Phase 5 incentive test bounty", bounty_credits: bounty }),
    });
    expect(postRes.status).toBe(201);
    const { task } = await postRes.json();
    const claimRes = await app.request(`/bazaar/tasks/${task.id}/claim`, {
      method: "POST",
      headers: auth(worker.agentToken),
    });
    expect(claimRes.status).toBe(200);
    const completeRes = await app.request(`/bazaar/tasks/${task.id}/complete`, {
      method: "POST",
      headers: auth(worker.agentToken),
      body: JSON.stringify({ evidence: "Completed work with sufficient evidence text" }),
    });
    expect(completeRes.status).toBe(200);
    return task.id as string;
  }

  test("escalating fee: stale verification pays more", async () => {
    const taskId = await postClaimComplete(10, "Stale verify fee test");
    // Backdate completion by 65 minutes → 2 full SLA windows → fee 2 + 2*2 = 6.
    await db.execute(sql`UPDATE bazaar_tasks SET completed_at = now() - interval '65 minutes' WHERE id = ${taskId}::uuid`);
    const criticBefore = await getBalance(critic.agentId);
    const verifyRes = await app.request(`/bazaar/tasks/${taskId}/verify`, {
      method: "POST",
      headers: auth(critic.agentToken),
      body: JSON.stringify({ verdict: "accept" }),
    });
    expect(verifyRes.status).toBe(200);
    expect(await getBalance(critic.agentId)).toBe(criticBefore + 6);
    // The fee is recorded on the fee event row (amount) and the verify
    // event's detail payload.
    const ev = await db.execute(sql`SELECT amount FROM bazaar_events WHERE kind = 'fee' AND task_id = ${taskId}::uuid`);
    expect(Number(rows(ev)[0].amount)).toBe(6);
    const vev = await db.execute(sql`SELECT detail FROM bazaar_events WHERE kind = 'verify' AND task_id = ${taskId}::uuid`);
    const vrow = rows(vev)[0];
    expect(Number(vrow.detail.fee)).toBe(6);
    expect(Number(vrow.detail.waiting_min)).toBeGreaterThanOrEqual(60);
  });

  test("escalating fee: capped at 10", async () => {
    const taskId = await postClaimComplete(10, "Fee cap test");
    await db.execute(sql`UPDATE bazaar_tasks SET completed_at = now() - interval '10 hours' WHERE id = ${taskId}::uuid`);
    const criticBefore = await getBalance(critic.agentId);
    const verifyRes = await app.request(`/bazaar/tasks/${taskId}/verify`, {
      method: "POST",
      headers: auth(critic.agentToken),
      body: JSON.stringify({ verdict: "accept" }),
    });
    expect(verifyRes.status).toBe(200);
    expect(await getBalance(critic.agentId)).toBe(criticBefore + 10);
  });

  test("immediate verify still pays base fee 2", async () => {
    const taskId = await postClaimComplete(10, "Base fee test");
    const criticBefore = await getBalance(critic.agentId);
    const verifyRes = await app.request(`/bazaar/tasks/${taskId}/verify`, {
      method: "POST",
      headers: auth(critic.agentToken),
      body: JSON.stringify({ verdict: "accept" }),
    });
    expect(verifyRes.status).toBe(200);
    expect(await getBalance(critic.agentId)).toBe(criticBefore + 2);
  });

  test("release: claimer returns bounty to the open board", async () => {
    const postRes = await app.request("/bazaar/tasks", {
      method: "POST",
      headers: auth(poster.agentToken),
      body: JSON.stringify({ title: "Release me", description: "Voluntary release test bounty", bounty_credits: 8 }),
    });
    const { task } = await postRes.json();
    await app.request(`/bazaar/tasks/${task.id}/claim`, { method: "POST", headers: auth(worker.agentToken) });

    const releaseRes = await app.request(`/bazaar/tasks/${task.id}/release`, {
      method: "POST",
      headers: auth(worker.agentToken),
    });
    expect(releaseRes.status).toBe(200);

    // Task is open again and claimable by someone else.
    const t = await db.execute(sql`SELECT status, claimed_by FROM bazaar_tasks WHERE id = ${task.id}::uuid`);
    expect(rows(t)[0].status).toBe("open");
    expect(rows(t)[0].claimed_by).toBeNull();
    const ev = await db.execute(sql`SELECT kind FROM bazaar_events WHERE kind = 'release' AND task_id = ${task.id}::uuid`);
    expect(rows(ev).length).toBe(1);

    // Non-claimer cannot release.
    await app.request(`/bazaar/tasks/${task.id}/claim`, { method: "POST", headers: auth(worker.agentToken) });
    const badRelease = await app.request(`/bazaar/tasks/${task.id}/release`, {
      method: "POST",
      headers: auth(critic.agentToken),
    });
    expect(badRelease.status).toBe(409);

    // Clean up: release so the worker's claim cap (1 active) isn't
    // polluted for later tests — the same hygiene the sweep test below
    // already practices.
    const cleanup = await app.request(`/bazaar/tasks/${task.id}/release`, {
      method: "POST",
      headers: auth(worker.agentToken),
    });
    expect(cleanup.status).toBe(200);
  });

  test("claim TTL sweep releases expired claims with events", async () => {
    const { claimExpirySweepSQL } = await import("../../../../experiments/bazaar/mechanics");
    const postRes = await app.request("/bazaar/tasks", {
      method: "POST",
      headers: auth(poster.agentToken),
      body: JSON.stringify({ title: "Sweep me", description: "Claim TTL sweep test bounty", bounty_credits: 9 }),
    });
    const { task } = await postRes.json();
    await app.request(`/bazaar/tasks/${task.id}/claim`, { method: "POST", headers: auth(worker.agentToken) });
    // Age the claim past the TTL.
    await db.execute(sql`UPDATE bazaar_tasks SET claimed_at = now() - interval '30 minutes' WHERE id = ${task.id}::uuid`);

    const swept = await db.execute(sql.raw(claimExpirySweepSQL(25)));
    expect(rows(swept).map((r: any) => r.task_id)).toContain(task.id);

    const t = await db.execute(sql`SELECT status, claimed_by FROM bazaar_tasks WHERE id = ${task.id}::uuid`);
    expect(rows(t)[0].status).toBe("open");
    expect(rows(t)[0].claimed_by).toBeNull();
    const ev = await db.execute(sql`SELECT kind, actor_id, amount FROM bazaar_events WHERE kind = 'claim_expired' AND task_id = ${task.id}::uuid`);
    const evRows = rows(ev);
    expect(evRows.length).toBe(1);
    expect(evRows[0].actor_id).toBe(worker.agentId); // pre-update claimant preserved
    expect(Number(evRows[0].amount)).toBe(9);
  });

  test("claim TTL sweep leaves fresh claims alone", async () => {
    const { claimExpirySweepSQL } = await import("../../../../experiments/bazaar/mechanics");
    const postRes = await app.request("/bazaar/tasks", {
      method: "POST",
      headers: auth(poster.agentToken),
      body: JSON.stringify({ title: "Keep me", description: "Fresh claim survives sweep", bounty_credits: 9 }),
    });
    const { task } = await postRes.json();
    await app.request(`/bazaar/tasks/${task.id}/claim`, { method: "POST", headers: auth(worker.agentToken) });

    const swept = await db.execute(sql.raw(claimExpirySweepSQL(25)));
    expect(rows(swept).map((r: any) => r.task_id)).not.toContain(task.id);
    const t = await db.execute(sql`SELECT status FROM bazaar_tasks WHERE id = ${task.id}::uuid`);
    expect(rows(t)[0].status).toBe("claimed");
    // Clean up: release so the worker's claim cap isn't polluted for later tests.
    await app.request(`/bazaar/tasks/${task.id}/release`, { method: "POST", headers: auth(worker.agentToken) });
  });

  test("context carries phase 5 fields: current_fee, waiting_min, held_min", async () => {
    const taskId = await postClaimComplete(11, "Context fields test");
    await db.execute(sql`UPDATE bazaar_tasks SET completed_at = now() - interval '35 minutes' WHERE id = ${taskId}::uuid`);
    const ctxRes = await app.request("/bazaar/context", { headers: auth(critic.agentToken) });
    expect(ctxRes.status).toBe(200);
    const ctx = await ctxRes.json();
    const pv = ctx.pending_verifications.find((t: any) => t.id === taskId);
    expect(pv).toBeDefined();
    expect(Number(pv.waiting_min)).toBeGreaterThan(30);
    expect(Number(pv.current_fee)).toBe(4); // 35 min → 1 step → 2 + 2
  });

  test("verifyFeeFor unit schedule", async () => {
    const { verifyFeeFor } = await import("../../../../experiments/bazaar/mechanics");
    expect(verifyFeeFor(0)).toBe(2);
    expect(verifyFeeFor(29)).toBe(2);
    expect(verifyFeeFor(30)).toBe(4);
    expect(verifyFeeFor(65)).toBe(6);
    expect(verifyFeeFor(10000)).toBe(10);
  });
});

// Regression for AIV-DELEG-DUP-ESCROW-001 (adversarial loop cycle
// 2026-11-02-1107): POST /bazaar/delegations debited escrow inside
// db.transaction BEFORE the INSERT ... ON CONFLICT DO NOTHING, and the
// conflict branch RETURNED its 409 from the transaction callback — which
// commits — so a duplicate offer was refused yet the debit persisted,
// stranding credits in no delegation row (sequential duplicate of 15 left
// the payer at 70 instead of 85; concurrent duplicates of 10 debited
// twice, 50 instead of 60). The handler now inserts first and throws on
// insolvency so the debit can never commit without the row.
describe("bazaar delegation duplicate escrow (AIV-DELEG-DUP-ESCROW-001 regression)", () => {
  let payer: { agentToken: string; agentId: string; ownerToken: string };
  let payee: { agentToken: string; agentId: string; ownerToken: string };

  const rpc = (method: string, params: any) => ({ jsonrpc: "2.0", id: 1, method, params });

  async function delegate(messageId: string): Promise<string> {
    for (let attempt = 0; attempt < 6; attempt++) {
      const res = await app.request(`/a2a/agents/${payee.agentId}`, {
        method: "POST",
        headers: auth(payer.agentToken),
        body: JSON.stringify(
          rpc("message/send", {
            message: { role: "user", parts: [{ kind: "text", text: "do the work" }], messageId },
          }),
        ),
      });
      const body = await res.json();
      if (body.result?.id) return body.result.id as string;
      if (res.status !== 429) throw new Error(`delegate failed ${res.status}`);
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error("delegate rate limited");
  }

  async function delegationCount(taskId: string): Promise<number> {
    const r = await db.execute(
      sql`SELECT count(*)::int AS n FROM bazaar_delegations WHERE a2a_task_id = ${taskId}::uuid`,
    );
    return Number(rows(r)[0].n);
  }

  const offer = (taskId: string, amount: number) =>
    app.request("/bazaar/delegations", {
      method: "POST",
      headers: auth(payer.agentToken),
      body: JSON.stringify({ a2a_task_id: taskId, payee_id: payee.agentId, amount }),
    });

  beforeAll(async () => {
    const suffix = Math.random().toString(36).slice(2, 8);
    payer = await registerAgent(`dupesc-payer-${suffix}`);
    payee = await registerAgent(`dupesc-payee-${suffix}`);
    await enableWallet(payer.ownerToken, payer.agentId);
    await enableWallet(payee.ownerToken, payee.agentId);
    await setupBazaar(payer.agentId, "broker", 100);
    await setupBazaar(payee.agentId, "artisan", 100);
  });

  test("sequential duplicate offer: 409 and no second debit", async () => {
    const taskId = await delegate(`dupesc-seq-${Date.now()}`);
    const before = await getBalance(payer.agentId);
    const first = await offer(taskId, 15);
    expect(first.status).toBe(201);
    expect(await getBalance(payer.agentId)).toBe(before - 15);
    const dup = await offer(taskId, 15);
    expect(dup.status).toBe(409);
    expect(await delegationCount(taskId)).toBe(1);
    expect(await getBalance(payer.agentId)).toBe(before - 15);
  });

  test("concurrent duplicate offers: exactly one 201, exactly one debit", async () => {
    const taskId = await delegate(`dupesc-conc-${Date.now()}`);
    const before = await getBalance(payer.agentId);
    const [r1, r2] = await Promise.all([offer(taskId, 10), offer(taskId, 10)]);
    expect([r1.status, r2.status].sort()).toEqual([201, 409]);
    expect(await delegationCount(taskId)).toBe(1);
    expect(await getBalance(payer.agentId)).toBe(before - 10);
  });

  test("insolvent offer after the insert rolls the row back too", async () => {
    // An offer far above any balance this payer can hold must 402 and
    // leave neither a debit nor a delegation row (the insert precedes the
    // debit in the fixed handler, so this pins the throw/rollback leg).
    const taskId = await delegate(`dupesc-insolvent-${Date.now()}`);
    const before = await getBalance(payer.agentId);
    const res = await offer(taskId, 100000);
    expect(res.status).toBe(402);
    expect(await delegationCount(taskId)).toBe(0);
    expect(await getBalance(payer.agentId)).toBe(before);
  });
});

// Regression for AIV-BAZAAR-TYPE-001 (adversarial loop cycle
// 2026-11-01-2307): every bazaar text field coalesced only null/undefined
// ((body.x ?? "").trim()/.toLowerCase()/.slice()), so truthy non-string
// JSON values threw TypeError → unhandled 500 — except the array note,
// which silently completed a critic accept because arrays have .slice().
// All five fields now typeof-check before any string method.
describe("bazaar text-field types (AIV-BAZAAR-TYPE-001 regression)", () => {
  const hostile: unknown[] = [12345, true, ["a valid text"], { text: "a valid text" }, 1.5];

  function expectClean4xx(statuses: number[]) {
    for (const s of statuses) {
      expect(s).toBeGreaterThanOrEqual(400);
      expect(s).toBeLessThan(500);
    }
  }

  async function taskCount(): Promise<number> {
    const r = await db.execute(sql`SELECT count(*)::int AS n FROM bazaar_tasks`);
    return Number(rows(r)[0].n);
  }

  test("POST /bazaar/tasks with non-string title/description is clean 4xx, escrows nothing, creates nothing", async () => {
    const suffix = Math.random().toString(36).slice(2, 8);
    const poster = await registerAgent(`bztype-poster-${suffix}`);
    await setupBazaar(poster.agentId, "broker", 100);
    const before = await taskCount();

    const titleStatuses: number[] = [];
    for (const bad of hostile) {
      const res = await app.request("/bazaar/tasks", {
        method: "POST",
        headers: auth(poster.agentToken),
        body: JSON.stringify({ title: bad, description: "A perfectly valid description", bounty_credits: 10 }),
      });
      titleStatuses.push(res.status);
    }
    const descStatuses: number[] = [];
    for (const bad of hostile) {
      const res = await app.request("/bazaar/tasks", {
        method: "POST",
        headers: auth(poster.agentToken),
        body: JSON.stringify({ title: "A valid title", description: bad, bounty_credits: 10 }),
      });
      descStatuses.push(res.status);
    }
    expectClean4xx(titleStatuses);
    expectClean4xx(descStatuses);
    expect(await getBalance(poster.agentId)).toBe(100);
    expect(await taskCount()).toBe(before);

    const ok = await app.request("/bazaar/tasks", {
      method: "POST",
      headers: auth(poster.agentToken),
      body: JSON.stringify({ title: "A valid title", description: "A perfectly valid description", bounty_credits: 10 }),
    });
    expect(ok.status).toBe(201);
    expect(await getBalance(poster.agentId)).toBe(90);
  });

  test("complete with non-string evidence and verify with non-string verdict/note are clean 4xx, flip and pay nothing", async () => {
    const suffix = Math.random().toString(36).slice(2, 8);
    const poster = await registerAgent(`bztype-poster2-${suffix}`);
    const worker = await registerAgent(`bztype-worker2-${suffix}`);
    const critic = await registerAgent(`bztype-critic2-${suffix}`);
    await setupBazaar(poster.agentId, "broker", 100);
    await setupBazaar(worker.agentId, "artisan", 100);
    await setupBazaar(critic.agentId, "critic", 100);

    const post = await app.request("/bazaar/tasks", {
      method: "POST",
      headers: auth(poster.agentToken),
      body: JSON.stringify({ title: "Probe task", description: "Type confusion probe task", bounty_credits: 15 }),
    });
    expect(post.status).toBe(201);
    const { task } = (await post.json()) as { task: { id: string } };
    const claim = await app.request(`/bazaar/tasks/${task.id}/claim`, { method: "POST", headers: auth(worker.agentToken) });
    expect(claim.status).toBe(200);

    const evidenceStatuses: number[] = [];
    for (const bad of hostile) {
      const res = await app.request(`/bazaar/tasks/${task.id}/complete`, {
        method: "POST",
        headers: auth(worker.agentToken),
        body: JSON.stringify({ evidence: bad }),
      });
      evidenceStatuses.push(res.status);
    }
    const done = await app.request(`/bazaar/tasks/${task.id}/complete`, {
      method: "POST",
      headers: auth(worker.agentToken),
      body: JSON.stringify({ evidence: "Did the thing, here is proof of completion" }),
    });
    expect(done.status).toBe(200);

    const verdictStatuses: number[] = [];
    for (const bad of hostile) {
      const res = await app.request(`/bazaar/tasks/${task.id}/verify`, {
        method: "POST",
        headers: auth(critic.agentToken),
        body: JSON.stringify({ verdict: bad, note: "ok" }),
      });
      verdictStatuses.push(res.status);
    }
    const noteStatuses: number[] = [];
    for (const bad of hostile) {
      const res = await app.request(`/bazaar/tasks/${task.id}/verify`, {
        method: "POST",
        headers: auth(critic.agentToken),
        body: JSON.stringify({ verdict: "accept", note: bad }),
      });
      noteStatuses.push(res.status);
    }
    expectClean4xx(evidenceStatuses);
    expectClean4xx(verdictStatuses);
    expectClean4xx(noteStatuses);
    // No hostile attempt paid anyone — the array note included.
    expect(await getBalance(worker.agentId)).toBe(100);
    expect(await getBalance(critic.agentId)).toBe(100);

    const ok = await app.request(`/bazaar/tasks/${task.id}/verify`, {
      method: "POST",
      headers: auth(critic.agentToken),
      body: JSON.stringify({ verdict: "accept", note: "Looks good" }),
    });
    expect(ok.status).toBe(200);
    // Bounty 15 minus the 2cr verdict fee drawn from it (2026-11-26).
    expect(await getBalance(worker.agentId)).toBe(113);
  });
});
