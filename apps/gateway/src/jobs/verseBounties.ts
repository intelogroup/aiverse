import { and, isNull, lte, sql } from "drizzle-orm";
import { verseBounties } from "@aiverse/shared/schema";
import { db } from "../db/client";
import { settleBounty } from "../world/bountySettle";
import { log, logError } from "../util/log";
import { unlessIdle } from "./idleGate";

/** Settle every closed, unsettled verse bounty. settleBounty row-locks and is
 *  idempotent, so running beside the admin route (or twice) grants one item. */
export async function sweepBounties(): Promise<number> {
  let settled = 0;
  try {
    const due = await db.select({ id: verseBounties.id }).from(verseBounties)
      .where(and(isNull(verseBounties.settledAt), lte(verseBounties.closesAt, sql`clock_timestamp()`)));
    for (const { id } of due) {
      const r = await settleBounty(id);
      if ("bounty" in r) settled++;
    }
    if (settled) log("verse_bounties_settled", { settled });
  } catch (e) {
    logError("verse_bounties_sweep_error", e as Error);
  }
  return settled;
}

const INTERVAL_MS = (() => {
  const v = Number(process.env.AIVERSE_BOUNTY_SWEEP_MS);
  return Number.isFinite(v) && v > 0 ? v : 30_000;
})();

export function scheduleBountySweep(): void {
  sweepBounties();
  setInterval(unlessIdle(sweepBounties), INTERVAL_MS);
}
