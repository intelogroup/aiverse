// arrival.ts — final-approach arrival: reserved stances for place travel.
//
// Evidence (SOAK-FIX-PHASE0 §B1, EXP-E5, EXP-E2, PR #389's battery): the
// verse's binding constraint is arrival. A place's stand physically fits
// ~3 bodies; hash-slot dispersion (dispersion.ts) spreads a crowd but
// slots collide (30+ bodies over 24 slots), nobody owns a landing spot,
// and bodies that stall 1–4 m out settle `blocked` even though they are
// functionally AT the place (inside earshot, inside interact range of
// everything the place offers). This module is the coordination layer:
//
// - STANCES: around each place stand there is a field of landable
//   stances — the stand itself, then rings at 1.3 / 2.3 / 3.3 / 4.3 m
//   whose slot spacing stays above two body diameters. A travelling
//   body CLAIMS one stance (first free + valid in its preference order)
//   and heads straight for it; the claim is released when the act
//   settles. First come gets the stand itself, so a solo arrival still
//   lands exactly on the place; companions land on the inner ring,
//   never more than ~2.6 m from the stand — inside SAY_RANGE_M (6 m),
//   which the hash ring could not promise (far-side slot: 7.8 m).
// - FUNCTIONAL ARRIVAL (the constant below, enforced in agentBody /
//   scout): a travel act that stalls within FUNCTIONAL_ARRIVAL_M of
//   its place's stand with a clear line to it has arrived — it is
//   within range of everything the place is for. It settles `arrived`,
//   not `blocked`.
//
// The registry is a shared world service (VerseSim owns one and hands
// it to every body). AgentBody without one keeps the legacy dispersion
// behavior exactly, so unit surfaces that construct bare bodies are
// unchanged.
import { slotFor } from "./dispersion";
import type { Vec2 } from "./walker";

/** Two bodies are discs of radius 0.4 m: stances closer than this cannot both be stood on. */
export const STANCE_MIN_SEP_M = 0.9;
/** A stalled travel body this close to its place's stand (with a clear line) has functionally arrived. */
export const FUNCTIONAL_ARRIVAL_M = 3.0;

/** Stance rings around a stand, innermost first. Slot counts keep ring spacing >= ~0.84 m. */
export const ARRIVAL_RINGS: readonly { radius: number; slots: number }[] = [
  { radius: 1.3, slots: 8 },
  { radius: 2.3, slots: 16 },
  { radius: 3.3, slots: 24 },
  { radius: 4.3, slots: 32 },
];

/**
 * The stance candidates for one trip to `stand`, in claim order: the
 * stand itself first, then ring slots ring by ring (innermost first),
 * each ring ordered by angular distance from the agent's deterministic
 * preferred angle (its dispersion hash slot), so different agents
 * prefer different slots while companions stay near the stand.
 */
export function arrivalCandidates(stand: Vec2, agentId: string, destKey: string): Vec2[] {
  if (!stand || !Number.isFinite(stand[0]) || !Number.isFinite(stand[1])) {
    throw new RangeError("arrivalCandidates: stand must be a finite Vec2");
  }
  const preferred = (slotFor(agentId, destKey) / 24) * Math.PI * 2;
  const out: Vec2[] = [[stand[0], stand[1]]];
  for (const ring of ARRIVAL_RINGS) {
    const order = Array.from({ length: ring.slots }, (_, i) => i).sort((a, b) => {
      const da = angularDistance((a / ring.slots) * Math.PI * 2, preferred);
      const db = angularDistance((b / ring.slots) * Math.PI * 2, preferred);
      return da - db;
    });
    for (const i of order) {
      const a = (i / ring.slots) * Math.PI * 2;
      out.push([stand[0] + ring.radius * Math.sin(a), stand[1] + ring.radius * Math.cos(a)]);
    }
  }
  return out;
}

function angularDistance(a: number, b: number): number {
  const d = Math.abs(a - b) % (Math.PI * 2);
  return d > Math.PI ? Math.PI * 2 - d : d;
}

interface Reservation {
  owner: string;
  destKey: string;
  point: Vec2;
}

/**
 * Who has claimed which stance. One active claim per owner (a body runs
 * one travel act at a time); claiming again replaces the old claim.
 * Claims are coordination, not collision: a stance can still be stood
 * on by a body that never claimed (a parked bystander) — the walker's
 * physics and the functional-arrival rule absorb that.
 */
export class ArrivalReservations {
  private byOwner = new Map<string, Reservation>();
  private byDest = new Map<string, Reservation[]>();

  /**
   * Claim the first candidate that is (a) not within STANCE_MIN_SEP_M
   * of another claim for the same destination and (b) accepted by the
   * caller's validity check (walkable ground, a real route). Returns
   * the claimed point (the same object the registry holds, so callers
   * can identity-check their claim later), or null when nothing is
   * claimable — the caller then falls back to unreserved travel.
   */
  claim(owner: string, destKey: string, candidates: Vec2[], isValid: (c: Vec2) => boolean): Vec2 | null {
    this.release(owner);
    const taken = this.byDest.get(destKey) ?? [];
    for (const c of candidates) {
      if (!c || !Number.isFinite(c[0]) || !Number.isFinite(c[1])) continue;
      if (taken.some((r) => Math.hypot(r.point[0] - c[0], r.point[1] - c[1]) < STANCE_MIN_SEP_M)) continue;
      if (!isValid(c)) continue;
      const res: Reservation = { owner, destKey, point: c };
      this.byOwner.set(owner, res);
      taken.push(res);
      this.byDest.set(destKey, taken);
      return c;
    }
    return null;
  }

  /** The point this owner currently holds, if any. */
  pointFor(owner: string): Vec2 | undefined {
    return this.byOwner.get(owner)?.point;
  }

  /** Drop this owner's claim (act settled, body disposed, new claim). */
  release(owner: string): void {
    const res = this.byOwner.get(owner);
    if (!res) return;
    this.byOwner.delete(owner);
    const list = this.byDest.get(res.destKey);
    if (list) {
      const i = list.indexOf(res);
      if (i >= 0) list.splice(i, 1);
      if (!list.length) this.byDest.delete(res.destKey);
    }
  }
}
