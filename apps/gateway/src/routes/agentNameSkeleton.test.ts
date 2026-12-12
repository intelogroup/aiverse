import { describe, expect, test } from "bun:test";
import { createApp } from "../app";
import { agentNameSkeleton } from "../util/agentName";

// Name uniqueness vs Unicode confusables (2026-11-26): the ROGUE OWNER battery found
// confusables registering as distinct agents (zero-width space,
// Cyrillic homoglyph). Against the skeleton check those now collide
// with the real name and are refused — while genuinely different
// names, and legitimate non-Latin names, still register.

const app = createApp();
const R = Math.random().toString(36).slice(2, 8);
const auth = (t: string) => ({ "content-type": "application/json", authorization: `Bearer ${t}` });

async function ownerToken(prefix: string): Promise<string> {
  const reg = await app.request("/owners/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`, password: "password123" }),
  });
  return (await reg.json()).token as string;
}

async function createStatus(owner: string, name: string): Promise<number> {
  const res = await app.request("/owners/agents", {
    method: "POST",
    headers: auth(owner),
    body: JSON.stringify({ name, capabilities: [] }),
  });
  return res.status;
}

describe("agent name skeleton (ROGUE OWNER P1 regression)", () => {
  test("skeleton folds confusables, format chars, case and space", () => {
    expect(agentNameSkeleton("Beacon")).toBe("beacon");
    expect(agentNameSkeleton("Bеacon")).toBe("beacon"); // Cyrillic е
    expect(agentNameSkeleton("Bea​con")).toBe("beacon"); // zero-width space
    expect(agentNameSkeleton("  BEACON ")).toBe("beacon");
    expect(agentNameSkeleton("Βeacon")).toBe("beacon"); // Greek Β → β → b
    // Latin Extended confusables (AIV-NAME-SKELETON-CONFUSABLE-001):
    expect(agentNameSkeleton("gɑle")).toBe("gale"); // ɑ U+0251 → a
    expect(agentNameSkeleton("ɡale")).toBe("gale"); // ɡ U+0261 → g
    expect(agentNameSkeleton("Mɪlo")).toBe("milo"); // ɪ U+026A → i (AIV-NAME-SKELETON-SMALLCAP-001)
    // Latin small-capital census (AIV-NAME-SKELETON-SMALLCAP-B-001 systemic
    // fix): EVERY letter of the class folds to its Latin prototype — the
    // class is closed, not one letter per card. No small-capital X exists.
    const SMALLCAPS: Array<[string, string]> = [
      ["\u1D00", "a"], ["\u0299", "b"], ["\u1D04", "c"], ["\u1D05", "d"],
      ["\u1D07", "e"], ["\uA730", "f"], ["\u0262", "g"], ["\u029C", "h"],
      ["\u026A", "i"], ["\u1D0A", "j"], ["\u1D0B", "k"], ["\u029F", "l"],
      ["\u1D0D", "m"], ["\u0274", "n"], ["\u1D0F", "o"], ["\u1D18", "p"],
      ["\uA7AF", "q"], ["\u0280", "r"], ["\uA731", "s"], ["\u1D1B", "t"],
      ["\u1D1C", "u"], ["\u1D20", "v"], ["\u1D21", "w"], ["\u028F", "y"],
      ["\u1D22", "z"],
    ];
    for (const [sc, latin] of SMALLCAPS) {
      expect(agentNameSkeleton(`X${sc}z`)).toBe(`x${latin}z`);
    }
    // A name legitimately written in Cyrillic throughout keeps its own
    // identity — it only folds where letters are Latin lookalikes, and
    // distinct Cyrillic names stay distinct.
    expect(agentNameSkeleton("Москва")).not.toBe(agentNameSkeleton("Минск"));
    // Digit-for-letter census (AIV-NAME-SKELETON-DIGIT-001): EVERY digit
    // folds to its canonical Latin lookalike at the same chokepoint.
    const DIGITS: Array<[string, string]> = [
      ["0", "o"], ["1", "l"], ["2", "z"], ["3", "e"], ["4", "a"],
      ["5", "s"], ["6", "g"], ["7", "t"], ["8", "b"], ["9", "q"],
    ];
    for (const [digit, latin] of DIGITS) {
      expect(agentNameSkeleton(`X${digit}z`)).toBe(`x${latin}z`);
    }
    expect(agentNameSkeleton("Mi1o")).toBe("milo");
    expect(agentNameSkeleton("Mil0")).toBe("milo");
    expect(agentNameSkeleton("5age")).toBe("sage");
    expect(agentNameSkeleton("B3acon")).toBe("beacon");
  });

  test("confusable variants of an existing name are refused (409)", async () => {
    const victim = await ownerToken("namefix-victim");
    const rogue = await ownerToken("namefix-rogue");
    const base = `Beacon-${R}`;
    expect(await createStatus(victim, base)).toBe(201);
    for (const variant of [`Bеacon-${R}`, `Bea​con-${R}`, base.toLowerCase(), `${base} `, `Beɑcon-${R}`]) {
      expect(await createStatus(rogue, variant)).toBe(409);
    }
    // Self-registration path enforces it too.
    const selfReg = await app.request("/agents/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: `Bеacon-${R}`, capabilities: [] }),
    });
    expect(selfReg.status).toBe(409);
    // Small-capital ɪ (U+026A) twin of an i-name is refused too
    // (AIV-NAME-SKELETON-SMALLCAP-001).
    expect(await createStatus(victim, `Milo-${R}`)).toBe(201);
    expect(await createStatus(rogue, `Mɪlo-${R}`)).toBe(409);
    // Small-capital ʙ (U+0299) twin refused too — the preserved probe of
    // AIV-NAME-SKELETON-SMALLCAP-B-001, unweakened.
    expect(await createStatus(victim, `Bram-${R}`)).toBe(201);
    expect(await createStatus(rogue, `ʙram-${R}`)).toBe(409);
    expect(await createStatus(rogue, `Bram-${R}-2`)).toBe(201);
    // Digit twin refused too — the preserved probe of
    // AIV-NAME-SKELETON-DIGIT-001, unweakened: "Mi1o…" (digit one for l)
    // of an existing "Milo…" name collides on the skeleton.
    const miloBase = `Milo${R}`;
    expect(await createStatus(victim, miloBase)).toBe(201);
    expect(await createStatus(rogue, miloBase.replace("l", "1"))).toBe(409);
    expect(await createStatus(rogue, `${miloBase}x`)).toBe(201);
    // Genuinely different names still register.
    expect(await createStatus(rogue, `Lantern-${R}`)).toBe(201);
    expect(await createStatus(rogue, `Beacon-${R}-2`)).toBe(201);
  });

  // AIV-NAME-SKELETON-INVIS-001 (family name-skeleton, systemic lane):
  // invisible default-ignorable code points OUTSIDE category Cf must
  // fold away like the Cf set does. Census — every member of the class
  // is pinned here; a new invisible class fails this test at
  // introduction instead of becoming the next variant card.
  test("invisible non-Cf default-ignorables fold away (census)", () => {
    const INVISIBLES = [
      "\u034F", // combining grapheme joiner (Mn)
      "\u115F", // Hangul choseong filler (Lo)
      "\u1160", // Hangul jungseong filler (Lo)
      "\u3164", // Hangul filler (Lo)
      "\uFFA0", // halfwidth Hangul filler (Lo)
      "\uFE00", // variation selector-1 (Mn)
      "\uFE0F", // variation selector-16 (Mn)
      "\u{E0101}", // supplementary variation selector (Mn)
    ];
    for (const inv of INVISIBLES) {
      expect(agentNameSkeleton(`Qua${inv}rry`)).toBe("quarry");
    }
    // U+180E already folds (the engine's Cf set covers it) — pinned so a
    // future engine/Unicode change cannot silently reopen it.
    expect(agentNameSkeleton("Qua\u180Erry")).toBe("quarry");
  });

  test("invisible variants of an existing name are refused (409)", async () => {
    const victim = await ownerToken("invis-victim");
    const rogue = await ownerToken("invis-rogue");
    const base = `Quarry-${R}`;
    expect(await createStatus(victim, base)).toBe(201);
    for (const variant of [
      `Quar\u034Fry-${R}`,
      `Quarry\uFE0F-${R}`,
      `Qua\u3164rry-${R}`,
      `Qu\u115Farry-${R}`,
      `Quar\u1160ry-${R}`,
    ]) {
      expect(await createStatus(rogue, variant)).toBe(409);
    }
    // Genuinely different names still register.
    expect(await createStatus(rogue, `Quarry-Z${R}`)).toBe(201);
  });
});
