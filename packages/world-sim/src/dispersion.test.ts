// dispersion.test.ts — acceptance tests for B1 destination dispersion.
//
// Written and hash-pinned BEFORE the implementation (Jim's rule: the
// acceptance target is fixed before the lane starts). The behavior under
// test, from SOAK-FIX-PHASE0-2026-11-28 §B1: a shared travel destination
// physically fits ~3 bodies, so simultaneous go_to traffic to one place
// mostly settles `blocked`. The fix gives each agent a deterministic
// per-agent landing slot on a ring around the destination for PLACE
// travel (go_to / run_to with a place) only. Interact-driven movement —
// stall stances, pickup approaches, sittable approaches, system-issued
// approach points (the out_of_reach hint, body-handle rewrites) and
// `precise` internal walks — keeps its EXACT point, always. POINT go_tos
// are never dispersed either: a point is an exact staging coordinate.
//
// SCOPE CORRECTION (2026-11-29, disclosed; original pin sha256
// aab0254272f74e37196cc974c203cf93b4d26f7e99ddb38050e8bef2ebbbabc7):
// the original pin also dispersed point travel. The existing gateway
// suite proved that wrong: world.test.ts uses point go_tos as exact
// staging — the hunt's "cash-stand-clear" move (line ~505) steps aside
// to a point so the next agent's interact is not blocked, and the Tea
// House doorstep walk (lines ~896-909) asserts landing within 1.5 m of
// the point. With points dispersed both failed (doorstep landed 2.04 m
// out; the stand-clear body landed beside the egg stand and blocked the
// interact). The point assertions below were rewritten to the corrected
// scope — points land EXACTLY — and the file re-pinned. The place-travel
// assertions are unchanged from the original pin.
//
// SECOND CORRECTION (2026-11-29, disclosed; intermediate pin sha256
// 21caef6a6c6cb2a1066237b5a46f7c17e9ac6dffa462392ace5b13f9ff3822a1):
// always-disperse place travel broke another world.test.ts contract —
// "discovery XP uses the settled place once and heard speech has a
// cooldown" (lines ~292-309): the listener waits 5.52 m from the
// shop-102 stand and SAY_RANGE_M is 6, so a far-side ring slot (up to
// 7.8 m away) silently leaves the speaker unheard; whether the test
// passed became a coin flip on the agent's random UUID. The mechanism
// is now crowd-aware, which is also the brief's own solo-arrival
// requirement in its strongest form: the body heads for the stand and
// diverts to its slot the moment the stand is full (2+ other bodies
// within 1.2 m of it), checked continuously en route. Solo and
// one-companion arrivals land EXACTLY; crowds spread.
// The assertions below pin both sides of that line.
import { describe, expect, test } from "bun:test";
import { ActorRegistry } from "./actors";
import { AgentBody } from "./agentBody";
import { BODY_REMY } from "./bodies";
import {
  DISPERSE_RADIUS_M,
  DISPERSE_SLOTS,
  dispersedPoint,
  ringPoint,
  slotFor,
} from "./dispersion";
import type { ScoutPlace } from "./scout";
import { STALL_CONSUMABLES } from "./stallConsumables";
import type { Vec2, World } from "./walker";

// ---------------------------------------------------------------------------
// Pure slot math

describe("dispersion slot math", () => {
  test("constants are the measured prototype's shape", () => {
    expect(DISPERSE_SLOTS).toBe(24);
    expect(DISPERSE_RADIUS_M).toBe(2.3);
  });

  test("slotFor is deterministic and in range", () => {
    for (let i = 0; i < 100; i++) {
      expect(slotFor("agent-007", "place:plaza-test")).toBe(slotFor("agent-007", "place:plaza-test"));
    }
    const s = slotFor("agent-007", "place:plaza-test");
    expect(s).toBeGreaterThanOrEqual(0);
    expect(s).toBeLessThan(DISPERSE_SLOTS);
  });

  test("slotFor spreads agents across the ring", () => {
    const seen = new Set<number>();
    for (let i = 0; i < 48; i++) seen.add(slotFor(`agent-${String(i).padStart(3, "0")}`, "place:plaza-test"));
    expect(seen.size).toBeGreaterThanOrEqual(16);
  });

  test("slotFor depends on the destination as well as the agent", () => {
    // FNV-1a calibration values, fixed when these tests were pinned.
    // (The point-shaped key pins the hash math only; AgentBody's policy
    // never disperses point travel — see the scope note at the top.)
    expect(slotFor("agent-000", "place:plaza-test")).toBe(15);
    expect(slotFor("agent-000", "place:other")).toBe(8);
    expect(slotFor("agent-000", "point:42,10")).toBe(16);
  });

  test("ringPoint sits on the ring at the slot angle", () => {
    const dest: Vec2 = [42, 10];
    const p0 = ringPoint(dest, 0);
    expect(p0[0]).toBeCloseTo(42, 9);
    expect(p0[1]).toBeCloseTo(10 + DISPERSE_RADIUS_M, 9);
    for (let slot = 0; slot < DISPERSE_SLOTS; slot++) {
      const p = ringPoint(dest, slot);
      expect(Math.hypot(p[0] - dest[0], p[1] - dest[1])).toBeCloseTo(DISPERSE_RADIUS_M, 9);
    }
  });

  test("dispersedPoint returns the agent's own slot when it is valid", () => {
    const dest: Vec2 = [42, 10];
    const got = dispersedPoint("agent-000", "place:plaza-test", dest, () => true);
    expect(got).not.toBeNull();
    expect(got![0]).toBeCloseTo(ringPoint(dest, 15)[0], 9);
    expect(got![1]).toBeCloseTo(ringPoint(dest, 15)[1], 9);
  });

  test("dispersedPoint falls back in deterministic slot order", () => {
    const dest: Vec2 = [42, 10];
    const start = slotFor("agent-000", "place:plaza-test");
    let calls = 0;
    const got = dispersedPoint("agent-000", "place:plaza-test", dest, () => ++calls > 3);
    expect(calls).toBe(4);
    const want = ringPoint(dest, (start + 3) % DISPERSE_SLOTS);
    expect(got![0]).toBeCloseTo(want[0], 9);
    expect(got![1]).toBeCloseTo(want[1], 9);
  });

  test("dispersedPoint gives up (null) when no slot is valid", () => {
    expect(dispersedPoint("agent-000", "place:plaza-test", [42, 10], () => false)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// AgentBody integration on a flat fake world (ground everywhere at y=0.2,
// no obstacles, optional circular holes where the ground vanishes).

const PLACE: ScoutPlace = {
  id: "plaza-test", kind: "landmark", name: "Plaza Test",
  pos: [42, 10], stand: [42, 10], heading: 0,
};

function flatWorld(holes: { x: number; z: number; r: number }[] = []): World {
  return {
    groundY: (x, z) => (holes.some((h) => Math.hypot(x - h.x, z - h.z) < h.r) ? null : 0.2),
    blocked: () => null,
  };
}

function makeBody(id: string, world: World, actors = new ActorRegistry(), spawn?: { x: number; z: number }): AgentBody {
  return new AgentBody({
    id,
    world,
    planningWorld: world,
    actors,
    places: [PLACE],
    sittables: [],
    hipsY: BODY_REMY.hipsY,
    ...(spawn ? { spawn } : {}),
    clockMs: () => 0,
  });
}

/** Step the body (and any bystanders) until the act settles. */
async function runAct(body: AgentBody, action: Parameters<AgentBody["act"]>[0], bystanders: AgentBody[] = [], maxSteps = 6000) {
  const p = body.act(action);
  let done = false;
  void p.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < maxSteps && !done; i++) {
    body.step(1 / 30);
    for (const b of bystanders) b.step(1 / 30);
    await Promise.resolve();
  }
  if (!done) throw new Error(`act did not settle: ${JSON.stringify(action)}`);
  return p;
}

const distTo = (body: AgentBody, p: Vec2) => Math.hypot(body.state.x - p[0], body.state.z - p[1]);

/** Step every body together until all the given acts settle (a crowd arriving at once). */
async function runConcurrent(steppers: AgentBody[], acts: { body: AgentBody; action: Parameters<AgentBody["act"]>[0] }[], maxSteps = 12000) {
  const ps = acts.map(({ body, action }) => body.act(action));
  const dones = acts.map(() => false);
  ps.forEach((p, i) => void p.then(() => { dones[i] = true; }, () => { dones[i] = true; }));
  for (let s = 0; s < maxSteps && !dones.every(Boolean); s++) {
    for (const b of steppers) b.step(1 / 30);
    await Promise.resolve();
  }
  if (!dones.every(Boolean)) throw new Error("concurrent acts did not settle");
  return Promise.all(ps);
}

/** Park a body on the plaza stand: a solo arrival lands exactly (no crowd, no diversion). */
async function parkAtStand(id: string, world: World, actors: ActorRegistry, bystanders: AgentBody[] = []): Promise<AgentBody> {
  const body = makeBody(id, world, actors);
  const outcome = await runAct(body, { type: "go_to", place: "plaza-test" }, bystanders);
  expect(outcome.status).toBe("arrived");
  expect(distTo(body, PLACE.stand)).toBeLessThanOrEqual(0.65);
  return body;
}

describe("AgentBody destination dispersion", () => {
  test("a solo place arrival lands exactly on the stand and still names the place", async () => {
    const body = makeBody("b1-solo", flatWorld());
    const outcome = await runAct(body, { type: "go_to", place: "plaza-test" });
    expect(outcome.ok).toBe(true);
    expect(outcome.status).toBe("arrived");
    expect(outcome.target).toBe("plaza-test");
    expect(distTo(body, PLACE.stand)).toBeLessThanOrEqual(0.65);
  }, 60_000);

  test("point travel is NEVER dispersed — a point is an exact staging coordinate", async () => {
    const body = makeBody("b1-point", flatWorld());
    const outcome = await runAct(body, { type: "go_to", point: [42, 10] });
    expect(outcome.status).toBe("arrived");
    expect(distTo(body, [42, 10])).toBeLessThanOrEqual(0.65);
  }, 60_000);

  test("a solo run_to arrival also lands exactly on the stand", async () => {
    const body = makeBody("b1-runner", flatWorld(), new ActorRegistry(), { x: -20, z: 10 });
    const outcome = await runAct(body, { type: "run_to", place: "plaza-test" });
    expect(outcome.status).toBe("arrived");
    expect(outcome.target).toBe("plaza-test");
    expect(distTo(body, PLACE.stand)).toBeLessThanOrEqual(0.65);
  }, 60_000);

  test("one body already at the stand does not divert the next arrival", async () => {
    const world = flatWorld();
    const actors = new ActorRegistry();
    const parked = await parkAtStand("b1-park-1", world, actors);
    const body = makeBody("b1-solo", world, actors);
    const outcome = await runAct(body, { type: "go_to", place: "plaza-test" }, [parked]);
    expect(outcome.status).toBe("arrived");
    expect(distTo(body, PLACE.stand)).toBeLessThanOrEqual(0.65);
  }, 60_000);

  test("same agent + same destination lands in the same spot every time", async () => {
    const a = makeBody("b1-solo", flatWorld());
    await runAct(a, { type: "go_to", place: "plaza-test" });
    const b = makeBody("b1-solo", flatWorld());
    await runAct(b, { type: "go_to", place: "plaza-test" });
    expect(Math.hypot(a.state.x - b.state.x, a.state.z - b.state.z)).toBeLessThanOrEqual(0.3);
  }, 60_000);

  test("a crowd at one place spreads onto ring slots; the first arrivals hold the stand", async () => {
    const world = flatWorld();
    const actors = new ActorRegistry();
    const parked1 = await parkAtStand("b1-park-1", world, actors);
    const parked2 = await parkAtStand("b1-park-2", world, actors, [parked1]);
    // Slot-calibrated ids (pairwise circular slot distance >= 3 for this place); one travels by run_to.
    const crowd: { id: string; run: boolean }[] = [
      { id: "agent-000", run: false }, { id: "agent-001", run: false },
      { id: "agent-002", run: true }, { id: "agent-005", run: false },
    ];
    const bodies = crowd.map((c, i) => makeBody(c.id, world, actors, { x: -20, z: -12 + i * 8 }));
    const outcomes = await runConcurrent(
      [parked1, parked2, ...bodies],
      bodies.map((body, i) => ({
        body,
        action: crowd[i].run
          ? { type: "run_to", place: "plaza-test" } as const
          : { type: "go_to", place: "plaza-test" } as const,
      })),
    );
    const landed: Vec2[] = [];
    bodies.forEach((body, i) => {
      expect(outcomes[i].status).toBe("arrived");
      expect(outcomes[i].target).toBe("plaza-test");
      const slot = ringPoint(PLACE.stand, slotFor(body.id, "place:plaza-test"));
      expect(distTo(body, slot)).toBeLessThanOrEqual(0.65);
      // Dispersed: NOT parked on the stand point itself.
      expect(distTo(body, PLACE.stand)).toBeGreaterThanOrEqual(1.6);
      landed.push([body.state.x, body.state.z]);
    });
    for (let i = 0; i < landed.length; i++) {
      for (let j = i + 1; j < landed.length; j++) {
        expect(Math.hypot(landed[i][0] - landed[j][0], landed[i][1] - landed[j][1])).toBeGreaterThanOrEqual(0.6);
      }
    }
  }, 120_000);

  test("a stall approach point is NEVER dispersed (the out_of_reach hint flow)", async () => {
    const body = makeBody("b1-solo", flatWorld());
    const approach = STALL_CONSUMABLES["stall-apple"].approach as unknown as Vec2;
    const outcome = await runAct(body, { type: "go_to", point: [...approach] });
    expect(outcome.status).toBe("arrived");
    expect(distTo(body, approach)).toBeLessThanOrEqual(0.65);
  }, 60_000);

  test("a precise internal walk is NEVER dispersed", async () => {
    const body = makeBody("b1-solo", flatWorld());
    const outcome = await runAct(body, { type: "go_to", point: [42, 10], precise: true });
    expect(outcome.status).toBe("arrived");
    expect(distTo(body, [42, 10])).toBeLessThanOrEqual(0.2);
  }, 60_000);

  test("a service-marked approach (body-handle rewrite) is NEVER dispersed", async () => {
    const body = makeBody("b1-solo", flatWorld());
    const outcome = await runAct(body, { type: "go_to", point: [42, 10], approach: true });
    expect(outcome.status).toBe("arrived");
    expect(distTo(body, [42, 10])).toBeLessThanOrEqual(0.65);
  }, 60_000);

  test("an invalid first slot falls back to the next slot in order", async () => {
    // b1-fb-0's first candidate for place:plaza-test is slot 12 (due
    // south of the stand); with the stand full and a hole on slot 12,
    // the landing moves to slot 13, not to the exact stand point.
    const dest: Vec2 = [42, 10];
    const first = ringPoint(dest, slotFor("b1-fb-0", "place:plaza-test"));
    const second = ringPoint(dest, (slotFor("b1-fb-0", "place:plaza-test") + 1) % DISPERSE_SLOTS);
    const world = flatWorld([{ x: first[0], z: first[1], r: 0.45 }]);
    const actors = new ActorRegistry();
    const parked1 = await parkAtStand("b1-park-1", world, actors);
    const parked2 = await parkAtStand("b1-park-2", world, actors, [parked1]);
    const body = makeBody("b1-fb-0", world, actors);
    const outcome = await runAct(body, { type: "go_to", place: "plaza-test" }, [parked1, parked2]);
    expect(outcome.status).toBe("arrived");
    expect(distTo(body, second)).toBeLessThanOrEqual(0.65);
    expect(distTo(body, dest)).toBeGreaterThanOrEqual(1.6);
  }, 60_000);

  test("an unroutable destination stays a refusal — dispersion never invents an arrival", async () => {
    const world = flatWorld([{ x: 42, z: 10, r: 5 }]);
    const body = makeBody("b1-solo", world);
    const outcome = await runAct(body, { type: "go_to", place: "plaza-test" });
    expect(outcome.ok).toBe(false);
    expect(outcome.status).toBe("blocked");
    expect(outcome.detail).toContain("no safe route");
  }, 60_000);
});
