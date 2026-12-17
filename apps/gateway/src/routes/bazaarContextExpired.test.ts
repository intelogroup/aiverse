import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "../app";
import { db } from "../db/client";
import { sql } from "drizzle-orm";
import { registerTestAgent } from "../testUtils/registerAgent";
import { HOUSE_AGENT_ID } from "./bazaar";
const PRIOR_BAZAAR_MODE = process.env.AIVERSE_BAZAAR_MODE;
process.env.AIVERSE_BAZAAR_MODE = "1";
const app = createApp();
const created: string[] = [];
afterAll(async () => { for (const id of created) await db.execute(sql`DELETE FROM bazaar_tasks WHERE id = ${id}::uuid`); if (PRIOR_BAZAAR_MODE === undefined) delete process.env.AIVERSE_BAZAAR_MODE; else process.env.AIVERSE_BAZAAR_MODE = PRIOR_BAZAAR_MODE; });
beforeAll(async () => {
  const schemaPath = join(import.meta.dir, "../../../../experiments/bazaar/schema.sql");
  const txt = readFileSync(schemaPath, "utf-8").split("\n").map(l=>l.replace(/--.*$/,"")).join("\n");
  for (const s of txt.split(";").map(x=>x.trim()).filter(Boolean)) await db.execute(sql.raw(s));
  await db.execute(sql`INSERT INTO agents (id,name,api_key_hash,agent_card) VALUES (${HOUSE_AGENT_ID}::uuid,'House Buyer','house-no-login','{}'::jsonb) ON CONFLICT (id) DO NOTHING`);
});
function rows(r:any):any[]{return (r.rows??r) as any[]}
async function houseOrder(expired:boolean){
  const r=await db.execute(sql`INSERT INTO bazaar_tasks (poster_id,title,description,bounty,status,wanted_pickup_id,expires_at) VALUES (${HOUSE_AGENT_ID}::uuid,'ContextProbe order','desc long enough',${expired?50:50},'open','market-hall-bakery-sample', ${expired?sql`now() - interval '1 minute'`:sql`now() + interval '1 hour'`}) RETURNING id`);
  const id=rows(r)[0].id; created.push(id); return id;
}
const auth=(t:string)=>({authorization:`Bearer ${t}`});
describe("bazaar context expired liveness",()=>{
  test("control: live house order appears in context open_bounties", async()=>{
    const viewer=await registerTestAgent(app,`ContextViewer-${Math.random().toString(36).slice(2,8)}`,{autonomous:false});
    const live=await houseOrder(false);
    const res=await app.request(`/bazaar/context`,{headers:auth(viewer.agentToken)});
    expect(res.status).toBe(200);
    const body:any=await res.json();
    expect(body.open_bounties.map((t:any)=>t.id)).toContain(live);
  });
  test("expired: unswept expired house order does NOT appear in context open_bounties", async()=>{
    const viewer=await registerTestAgent(app,`ContextViewer-${Math.random().toString(36).slice(2,8)}`,{autonomous:false});
    const dead=await houseOrder(true);
    const res=await app.request(`/bazaar/context`,{headers:auth(viewer.agentToken)});
    expect(res.status).toBe(200);
    const body:any=await res.json();
    expect(body.open_bounties.map((t:any)=>t.id)).not.toContain(dead);
  });
});
