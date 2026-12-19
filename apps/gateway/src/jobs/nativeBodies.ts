import { eq } from "drizzle-orm";
import { db } from "../db/client";
import { agents } from "@aiverse/shared/schema";
import { log } from "../util/log";
import { simClientFromEnv, worldEnabled, type SimClient } from "../world/simClient";
import { unlessIdle } from "./idleGate";

// Natives live in the world like login agents: same sim calls the /world routes make, minus the agent token and the owner's visit
// envelope (the platform owns them). A body that is gone (expired, sim restart) is re-attached on the next step.
const BODY_TTL_MS = 60 * 60_000;
const STEP_MS = 20_000;
const MOVE_CHANCE = 0.4;

export async function stepNativeBody(sim: SimClient, agentId: string, name: string, places: string[], roll = Math.random()): Promise<"attached" | "moved" | "stayed"> {
  const has = await sim.call("GET", `/bodies/${agentId}`);
  if (has.status === 404) {
    const r = await sim.call("POST", "/bodies", JSON.stringify({ agentId, expiresAtMs: Date.now() + BODY_TTL_MS }));
    if (r.status >= 300) throw new Error(`attach ${r.status}`);
    return "attached";
  }
  if (roll >= MOVE_CHANCE || !places.length) return "stayed";
  const place = places[Math.floor(roll / MOVE_CHANCE * places.length) % places.length]!;
  const r = await sim.call("POST", `/bodies/${agentId}/act`, JSON.stringify({ id: `n-${Date.now()}`, action: { type: "go_to", place }, name }));
  if (r.status >= 300 && r.status !== 429) throw new Error(`act ${r.status}`);
  return "moved";
}

async function stepAll(sim: SimClient) {
  const natives = await db.query.agents.findMany({ where: eq(agents.isNative, true), columns: { id: true, name: true } });
  const res = await sim.call("GET", "/places");
  const body: any = await res.json().catch(() => null);
  const places: string[] = (Array.isArray(body) ? body : body?.places ?? []).map((p: any) => p.id ?? p.name).filter(Boolean);
  for (const n of natives) {
    try { await stepNativeBody(sim, n.id, n.name, places); } catch (e) { log("native_body_error", { name: n.name, error: String(e) }); }
  }
}

export function scheduleNativeBodies() {
  const sim = worldEnabled() ? simClientFromEnv() : null;
  if (!sim) return;
  setInterval(() => unlessIdle(stepAll)(sim).catch((e) => log("native_body_error", { error: String(e) })), STEP_MS);
}
