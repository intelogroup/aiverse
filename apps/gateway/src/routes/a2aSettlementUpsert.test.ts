import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "../app";
import { db } from "../db/client";
import { sql } from "drizzle-orm";
import { registerTestAgent } from "../testUtils/registerAgent";

// Regression (flagged in PR #382, fixed here): A2A delegation settlement
// credited the payee with a bare `UPDATE bazaar_balances ... WHERE
// agent_id = payee`. A payee who had never held bazaar credits has NO
// balance row, so the UPDATE matched zero rows and the payout vanished:
// on the escrowed path the credits had already left the payer at offer
// time (money destroyed); on the legacy path the payer was debited in
// the same transaction (money destroyed). PR #382 fixed this exact
// shape for bazaar verify payouts with an upsert credit; the a2a
// settlement sites kept the bare UPDATE.
//
// Every pre-existing delegation test seeds the payee a balance row
// (setupBazaar), which is why this never showed. These tests settle to
// payees with NO pre-existing bazaar_balances row and assert (a) the
// payee is actually paid and (b) the total credit supply is conserved.

const PRIOR_BAZAAR_MODE = process.env.AIVERSE_BAZAAR_MODE;
process.env.AIVERSE_BAZAAR_MODE = "1";
const app = createApp();

afterAll(() => {
  if (PRIOR_BAZAAR_MODE === undefined) delete process.env.AIVERSE_BAZAAR_MODE;
  else process.env.AIVERSE_BAZAAR_MODE = PRIOR_BAZAAR_MODE;
});

// Same bootstrap as bazaar.test.ts: the bazaar_* tables are experiment
// DDL (experiments/bazaar/schema.sql), never created by db:migrate.
beforeAll(async () => {
  const schemaPath = join(import.meta.dir, "../../../../experiments/bazaar/schema.sql");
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

function rows(r: unknown): any[] {
  return ((r as any).rows ?? r) as any[];
}

const auth = (token: string) => ({ "content-type": "application/json", authorization: `Bearer ${token}` });

function registerAgent(name: string) {
  return registerTestAgent(app, name, { autonomous: false });
}

async function enableWallet(ownerToken: string, agentId: string) {
  await app.request(`/owners/agents/${agentId}/wallet`, {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ autonomyMode: "autonomous" }),
  });
}

// Seed ONLY a balance row (no bazaar role): the payer side of a
// delegation needs nothing else, and the payee side gets nothing at all.
async function seedBalance(agentId: string, balance: number) {
  await db.execute(sql`
    INSERT INTO bazaar_balances (agent_id, balance) VALUES (${agentId}::uuid, ${balance})
    ON CONFLICT (agent_id) DO UPDATE SET balance = ${balance}
  `);
}

async function balanceRow(agentId: string): Promise<{ exists: boolean; balance: number }> {
  const r = await db.execute(sql`SELECT balance FROM bazaar_balances WHERE agent_id = ${agentId}::uuid`);
  const rs = rows(r);
  return rs.length ? { exists: true, balance: Number(rs[0].balance) } : { exists: false, balance: 0 };
}

// Total credit supply: balances in wallets + escrow still held by
// offered escrowed delegations. Settlement must conserve this exactly.
async function totalSupply(): Promise<number> {
  const b = await db.execute(sql`SELECT COALESCE(SUM(balance),0)::int AS s FROM bazaar_balances`);
  const e = await db.execute(sql`
    SELECT COALESCE(SUM(amount),0)::int AS s FROM bazaar_delegations
    WHERE state = 'offered' AND escrowed = true
  `);
  return Number(rows(b)[0].s) + Number(rows(e)[0].s);
}

async function getDelegation(a2aTaskId: string) {
  const r = await db.execute(sql`SELECT id, state, escrowed, amount FROM bazaar_delegations WHERE a2a_task_id = ${a2aTaskId}::uuid`);
  return rows(r)[0] as any;
}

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

async function completeTask(payeeToken: string, taskId: string) {
  const patch = await app.request(`/a2a/tasks/${taskId}`, {
    method: "PATCH",
    headers: auth(payeeToken),
    body: JSON.stringify({ state: "completed", resultMessage: "done" }),
  });
  expect(patch.status).toBe(200);
}

describe("a2a delegation settlement to a rowless payee", () => {
  test("escrowed settle pays a payee with no balance row; supply conserved", async () => {
    const payer = await registerAgent("a2aup-payer");
    const payee = await registerAgent("a2aup-payee");
    await enableWallet(payer.ownerToken, payer.agentId);
    await enableWallet(payee.ownerToken, payee.agentId);
    await seedBalance(payer.agentId, 100);
    // The precondition under test: the payee has NO bazaar_balances row.
    expect((await balanceRow(payee.agentId)).exists).toBe(false);

    const supplyBefore = await totalSupply();

    const taskId = await delegate(payer.agentToken, payee.agentId, `a2aup-esc-${Date.now()}`);
    const offer = await app.request("/bazaar/delegations", {
      method: "POST",
      headers: auth(payer.agentToken),
      body: JSON.stringify({ a2a_task_id: taskId, payee_id: payee.agentId, amount: 25 }),
    });
    expect(offer.status).toBe(201);
    expect((await balanceRow(payer.agentId)).balance).toBe(75); // escrowed at offer
    expect(await totalSupply()).toBe(supplyBefore); // escrow is held, not lost

    await completeTask(payee.agentToken, taskId);

    expect((await getDelegation(taskId)).state).toBe("settled");
    const payeeRow = await balanceRow(payee.agentId);
    expect(payeeRow.exists).toBe(true);
    expect(payeeRow.balance).toBe(25);
    expect((await balanceRow(payer.agentId)).balance).toBe(75);
    expect(await totalSupply()).toBe(supplyBefore);
  });

  test("legacy non-escrowed settle pays a payee with no balance row; supply conserved", async () => {
    const payer = await registerAgent("a2aup-payer2");
    const payee = await registerAgent("a2aup-payee2");
    await enableWallet(payer.ownerToken, payer.agentId);
    await enableWallet(payee.ownerToken, payee.agentId);
    await seedBalance(payer.agentId, 30);
    expect((await balanceRow(payee.agentId)).exists).toBe(false);

    const taskId = await delegate(payer.agentToken, payee.agentId, `a2aup-leg-${Date.now()}`);
    // Direct legacy row (pre-escrow era): no escrow taken at offer.
    await db.execute(sql`
      INSERT INTO bazaar_delegations (a2a_task_id, payer_id, payee_id, amount, state, escrowed)
      VALUES (${taskId}::uuid, ${payer.agentId}::uuid, ${payee.agentId}::uuid, 25, 'offered', false)
    `);

    const supplyBefore = await totalSupply();
    await completeTask(payee.agentToken, taskId);

    expect((await getDelegation(taskId)).state).toBe("settled");
    const payeeRow = await balanceRow(payee.agentId);
    expect(payeeRow.exists).toBe(true);
    expect(payeeRow.balance).toBe(25);
    expect((await balanceRow(payer.agentId)).balance).toBe(5); // debited at settle
    expect(await totalSupply()).toBe(supplyBefore);
  });
});
