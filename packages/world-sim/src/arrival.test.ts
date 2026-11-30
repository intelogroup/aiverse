// arrival.test.ts — final-approach arrival: reserved stances + the
// reservation registry's rules. The live Gate 1 battery (arrivalGate.*)
// measures whether this moves arrival rates; these tests pin the
// mechanism's own contracts:
// - candidates start at the stand itself and spread over widening rings
//   whose spacing fits two bodies side by side;
// - a claim is exclusive within STANCE_MIN_SEP_M per destination, is
//   released cleanly, and is replaced (never duplicated) per owner;
// - with a shared registry, a solo traveller still lands exactly on the
//   stand, a second traveller lands on a ring stance (not the stand,
//   not on top of the first), and a later traveller can take the stand
//   again once earlier claims have settled and released.
// Bodies constructed WITHOUT the registry keep legacy dispersion —
// that surface is pinned by dispersion.test.ts and untouched here.
import { describe, expect, test } from "bun:test";
import { ActorRegistry } from "./actors";
import { AgentBody } from "./agentBody";
import {
  ARRIVAL_RINGS,
  ArrivalReservations,
  FUNCTIONAL_ARRIVAL_M,
  STANCE_MIN_SEP_M,
  arrivalCandidates,
} from "./arrival";
import { BODY_REMY } from "./bodies";
import type { ScoutPlace } from "./scout";
import type { Vec2, World } from "./walker";

describe("arrival candidates", () => {
  const stand: Vec2 = [42, 10];

  test("the stand itself is the first candidate", () => {
    const cs = arrivalCandidates(stand, "agent-000", "place:plaza-test");
    expect(cs[0]).toEqual([42, 10]);
  });

  test("candidates are deterministic per agent + destination", () => {
    expect(arrivalCandidates(stand, "agent-007", "place:x")).toEqual(arrivalCandidates(stand, "agent-007", "place:x"));
    expect(arrivalCandidates(stand, "agent-007", "place:x")).not.toEqual(arrivalCandidates(stand, "agent-008", "place:x"));
  });

  test("rings ascend and every ring's slots fit two bodies side by side", () => {
    const cs = arrivalCandidates(stand, "agent-000", "place:plaza-test");
    expect(cs.length).toBe(1 + ARRIVAL_RINGS.reduce((n, r) => n + r.slots, 0));
    let idx = 1;
    for (const ring of ARRIVAL_RINGS) {
      const pts = cs.slice(idx, idx + ring.slots);
      for (const p of pts) expect(Math.hypot(p[0] - stand[0], p[1] - stand[1])).toBeCloseTo(ring.radius, 9);
      for (let i = 0; i < pts.length; i++) {
        for (let j = i + 1; j < pts.length; j++) {
          expect(Math.hypot(pts[i][0] - pts[j][0], pts[i][1] - pts[j][1])).toBeGreaterThanOrEqual(0.8);
        }
      }
      idx += ring.slots;
    }
  });

  test("the functional radius is inside earshot (SAY_RANGE_M = 6)", () => {
    expect(FUNCTIONAL_ARRIVAL_M).toBeLessThan(6);
    expect(STANCE_MIN_SEP_M).toBeGreaterThan(0.8); // two body radii, plus margin
  });
});

describe("ArrivalReservations", () => {
  const stand: Vec2 = [42, 10];
  const cands = (id: string) => arrivalCandidates(stand, id, "place:plaza-test");

  test("first claimer gets the stand; the second gets a separated ring stance", () => {
    const reg = new ArrivalReservations();
    const a = reg.claim("a", "place:plaza-test", cands("a"), () => true);
    expect(a).toEqual([42, 10]);
    const b = reg.claim("b", "place:plaza-test", cands("b"), () => true);
    expect(b).not.toBeNull();
    expect(Math.hypot(b![0] - 42, b![1] - 10)).toBeGreaterThanOrEqual(STANCE_MIN_SEP_M);
  });

  test("release frees the stand for the next claimer", () => {
    const reg = new ArrivalReservations();
    reg.claim("a", "place:plaza-test", cands("a"), () => true);
    reg.release("a");
    expect(reg.pointFor("a")).toBeUndefined();
    expect(reg.claim("b", "place:plaza-test", cands("b"), () => true)).toEqual([42, 10]);
  });

  test("a new claim replaces the owner's old one (never two at once)", () => {
    const reg = new ArrivalReservations();
    reg.claim("a", "place:plaza-test", cands("a"), () => true);
    const again = reg.claim("a", "place:other", arrivalCandidates([0, 0], "a", "place:other"), () => true);
    expect(again).toEqual([0, 0]);
    // The old destination's stand is free again.
    expect(reg.claim("b", "place:plaza-test", cands("b"), () => true)).toEqual([42, 10]);
  });

  test("invalid candidates are skipped in order; all invalid gives null", () => {
    const reg = new ArrivalReservations();
    const cs = cands("a");
    const got = reg.claim("a", "place:plaza-test", cs, (c) => c !== cs[0] && c !== cs[1]);
    expect(got).toEqual(cs[2]);
    const reg2 = new ArrivalReservations();
    expect(reg2.claim("a", "place:plaza-test", cs, () => false)).toBeNull();
  });

  test("a full destination gives null, not a stacked claim", () => {
    const reg = new ArrivalReservations();
    const cs = cands("a");
    // Occupy every candidate with a synthetic owner each.
    cs.forEach((_, i) => reg.claim(`owner-${i}`, "place:plaza-test", [cs[i]], () => true));
    expect(reg.claim("late", "place:plaza-test", cs, () => true)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// AgentBody integration on the same flat fake world dispersion.test.ts
// uses — but WITH a shared registry in the deps.

const PLACE: ScoutPlace = {
  id: "plaza-test", kind: "landmark", name: "Plaza Test",
  pos: [42, 10], stand: [42, 10], heading: 0,
};

function flatWorld(): World {
  return { groundY: () => 0.2, blocked: () => null };
}

function makeBody(id: string, world: World, actors: ActorRegistry, arrivals: ArrivalReservations, spawn?: { x: number; z: number }): AgentBody {
  return new AgentBody({
    id, world, planningWorld: world, actors, arrivals,
    places: [PLACE], sittables: [], hipsY: BODY_REMY.hipsY,
    ...(spawn ? { spawn } : {}), clockMs: () => 0,
  });
}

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

const distTo = (body: AgentBody, p: Vec2) => Math.hypot(body.state.x - p[0], body.state.z - p[1]);

describe("AgentBody with arrival reservations", () => {
  test("a solo traveller still lands exactly on the stand", async () => {
    const world = flatWorld();
    const body = makeBody("arr-solo", world, new ActorRegistry(), new ArrivalReservations());
    const [outcome] = await runConcurrent([body], [{ body, action: { type: "go_to", place: "plaza-test" } }]);
    expect(outcome.status).toBe("arrived");
    expect(distTo(body, PLACE.stand)).toBeLessThanOrEqual(0.65);
  }, 60_000);

  test("two concurrent travellers land apart: stand + ring stance", async () => {
    const world = flatWorld();
    const actors = new ActorRegistry();
    const arrivals = new ArrivalReservations();
    const a = makeBody("arr-a", world, actors, arrivals, { x: -20, z: 6 });
    const b = makeBody("arr-b", world, actors, arrivals, { x: -20, z: 14 });
    const outcomes = await runConcurrent([a, b], [
      { body: a, action: { type: "go_to", place: "plaza-test" } },
      { body: b, action: { type: "go_to", place: "plaza-test" } },
    ]);
    expect(outcomes[0].status).toBe("arrived");
    expect(outcomes[1].status).toBe("arrived");
    expect(distTo(a, PLACE.stand)).toBeLessThanOrEqual(0.65);
    expect(distTo(b, PLACE.stand)).toBeGreaterThanOrEqual(1.0); // on a ring, not the stand
    expect(Math.hypot(a.state.x - b.state.x, a.state.z - b.state.z)).toBeGreaterThanOrEqual(0.9);
    // Both claims released on settle: a third traveller can take the stand.
    expect(arrivals.pointFor("arr-a")).toBeUndefined();
    expect(arrivals.pointFor("arr-b")).toBeUndefined();
  }, 60_000);
});
