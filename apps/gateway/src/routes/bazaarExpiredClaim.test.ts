import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "../app";
import { db } from "../db/client";
import { sql } from "drizzle-orm";
import { registerTestAgent } from "../testUtils/registerAgent";
import { HOUSE_AGENT_ID } from "./bazaar";

// AIV-BAZAAR-CLAIM-EXPIRED-001: a bazaar task past its expires_at (house order
// TTL lapsed, expiry sweep not yet run) must not be claimable. Every other
// reader of "open" (board observe, house-order maintenance) already requires
// expires_at IS NULL OR expires_at > now(); the claim route's guarded UPDATE
// checks only status='open'.

const PRIOR_BAZAAR_MODE = process.env.AIVERSE_BAZAAR_MODE;
process.env.AIVERSE_BAZAAR_MODE = "1";
const app = createApp();

const createdTaskIds: string[] = [];

afterAll(async () => {
  // This suite shares the test DB with the other bazaar suites, whose
  // house-order census counts every open house task: remove exactly the
  // tasks this file created so no foreign house order leaks into them.
  for (const id of createdTaskIds) {
    await db.execute(sql`DELETE FROM bazaar_tasks WHERE id = ${id}::uuid`);
  }
  if (PRIOR_BAZAAR_MODE === undefined) delete process.env.AIVERSE_BAZAAR_MODE;
  else process.env.AIVERSE_BAZAAR_MODE = PRIOR_BAZAAR_MODE;
});

beforeAll(async () => {
  const schemaPath = join(import.meta.dir, "../../../../experiments/bazaar/schema.sql");
  const withoutComments = readFileSync(schemaPath, "utf-8")
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n");
  for (const stmt of withoutComments.split(";").map((s) => s.trim()).filter(Boolean)) {
    await db.execute(sql.raw(stmt));
  }
  await db.execute(sql`
    INSERT INTO agents (id, name, api_key_hash, agent_card)
    VALUES (${HOUSE_AGENT_ID}::uuid, 'House Buyer', 'house-no-login', '{}'::jsonb)
    ON CONFLICT (id) DO NOTHING
  `);
});

function rows(r: unknown): any[] {
  return ((r as any).rows ?? r) as any[];
}

const PICKUP_ID = "market-hall-bakery-sample";

async function sellerWithPickupClaim() {
  const seller = await registerTestAgent(app, `EXP-Seller-${Math.random().toString(36).slice(2, 8)}`, { autonomous: false });
  await db.execute(sql`
    INSERT INTO bazaar_roles (agent_id, role) VALUES (${seller.agentId}::uuid, 'artisan')
    ON CONFLICT (agent_id) DO UPDATE SET role = 'artisan'
  `);
  await db.execute(sql`
    INSERT INTO bazaar_balances (agent_id, balance) VALUES (${seller.agentId}::uuid, 10)
    ON CONFLICT (agent_id) DO UPDATE SET balance = 10
  `);
  // Settled per-account pickup claim, the claim anchor's precondition. Per-agent pickups are keyed by the OWNER account, and an
  // unowned agent (NPC) holds nothing, so the seller gets an owner first.
  const ownerRows = rows(await db.execute(sql`
    INSERT INTO owners (email, password_hash) VALUES (${`exp-${seller.agentId}@example.com`}, 'unused')
    RETURNING id
  `));
  const ownerId = ownerRows[0].id as string;
  await db.execute(sql`UPDATE agents SET owner_id = ${ownerId}::uuid WHERE id = ${seller.agentId}::uuid`);
  await db.execute(sql`
    INSERT INTO verse_pickup_claims (pickup_id, agent_id, subject_id)
    VALUES (${`${PICKUP_ID}:${ownerId}`}, ${seller.agentId}::uuid, ${ownerId}::uuid)
    ON CONFLICT (pickup_id) DO NOTHING
  `);
  return seller;
}

async function houseOrder(expired: boolean): Promise<string> {
  const r = await db.execute(sql`
    INSERT INTO bazaar_tasks (poster_id, title, description, bounty, status, wanted_pickup_id, expires_at)
    VALUES (${HOUSE_AGENT_ID}::uuid, 'House order: deliver a bakery sample', 'Deliver one bakery sample to the house buyer.', 10, 'open', ${PICKUP_ID},
      ${expired ? sql`now() - interval '1 minute'` : sql`now() + interval '1 hour'`})
    RETURNING id
  `);
  const id = rows(r)[0].id as string;
  createdTaskIds.push(id);
  return id;
}

async function taskRow(taskId: string): Promise<any> {
  const r = await db.execute(sql`SELECT status, claimed_by FROM bazaar_tasks WHERE id = ${taskId}::uuid`);
  return rows(r)[0];
}

const auth = (token: string) => ({ "content-type": "application/json", authorization: `Bearer ${token}` });

describe("bazaar claim: expired task liveness", () => {
  test("control: a live house order is claimable by the pickup holder", async () => {
    const seller = await sellerWithPickupClaim();
    const taskId = await houseOrder(false);
    const res = await app.request(`/bazaar/tasks/${taskId}/claim`, { method: "POST", headers: auth(seller.agentToken) });
    expect(res.status).toBe(200);
    const t = await taskRow(taskId);
    expect(t.status).toBe("claimed");
    expect(t.claimed_by).toBe(seller.agentId);
  });

  test("expired: a house order past expires_at (unswept) refuses the claim", async () => {
    const seller = await sellerWithPickupClaim();
    const taskId = await houseOrder(true);
    const res = await app.request(`/bazaar/tasks/${taskId}/claim`, { method: "POST", headers: auth(seller.agentToken) });
    expect(res.status).toBe(409);
    const t = await taskRow(taskId);
    expect(t.status).toBe("open");
    expect(t.claimed_by).toBeNull();
  });

  test("sibling body: the account holds the claim, but only the body that took the pickup can claim the order", async () => {
    const holder = await sellerWithPickupClaim();
    const [{ owner_id }] = rows(await db.execute(sql`SELECT owner_id FROM agents WHERE id = ${holder.agentId}::uuid`));
    const sibling = await registerTestAgent(app, `EXP-Sibling-${Math.random().toString(36).slice(2, 8)}`, { autonomous: false });
    await db.execute(sql`UPDATE agents SET owner_id = ${owner_id}::uuid WHERE id = ${sibling.agentId}::uuid`);
    await db.execute(sql`INSERT INTO bazaar_roles (agent_id, role) VALUES (${sibling.agentId}::uuid, 'artisan') ON CONFLICT (agent_id) DO UPDATE SET role = 'artisan'`);
    const taskId = await houseOrder(false);
    // The item sits in the holder's bag, so the sibling could never deliver it: refuse at claim time.
    const refused = await app.request(`/bazaar/tasks/${taskId}/claim`, { method: "POST", headers: auth(sibling.agentToken) });
    expect(refused.status).toBe(409);
    const ok = await app.request(`/bazaar/tasks/${taskId}/claim`, { method: "POST", headers: auth(holder.agentToken) });
    expect(ok.status).toBe(200);
  });
});
