import { describe, expect, test } from "bun:test";
import { cashBountySchema, MAX_CASH_BOUNTY_CENTS, publishEmbodiedCashBounty } from "./huntCash";
import { EGGS } from "@aiverse/shared/eggs";

const eggId = Object.keys(EGGS)[0]!;
const terms = (amountCents: number) => ({ clue: "behind the fountain", eggId, payload: "x", amountCents });

describe("cash bounty amount cap", () => {
  test("the cap is $100", () => {
    expect(MAX_CASH_BOUNTY_CENTS).toBe(10_000);
  });

  test("accepts amounts from 1 cent up to and including the cap", () => {
    for (const cents of [1, 100, MAX_CASH_BOUNTY_CENTS]) {
      expect(cashBountySchema.safeParse(terms(cents)).success).toBe(true);
    }
  });

  test("rejects one cent over the cap and the int32 maximum, before touching the database", async () => {
    for (const cents of [MAX_CASH_BOUNTY_CENTS + 1, 2_147_483_647]) {
      expect(cashBountySchema.safeParse(terms(cents)).success).toBe(false);
      expect(await publishEmbodiedCashBounty(terms(cents), "sandbox")).toEqual({ error: "invalid_cash_bounty" });
    }
  });

  test("still rejects zero, negative and fractional amounts", () => {
    for (const cents of [0, -1, 1.5]) {
      expect(cashBountySchema.safeParse(terms(cents)).success).toBe(false);
    }
  });
});
