// dispersion.ts — B1 destination dispersion: deterministic per-agent
// landing slots for travel (go_to / run_to), so a crowd heading to one
// place does not pile onto a single point that physically fits ~3 bodies.
//
// Evidence (SOAK-FIX-PHASE0-2026-11-28 §B1): scripted bodies all sent to
// one shared point arrived 30% / 10% / 5% at N=10/30/60 — exactly 3
// arrivals at every N, everyone else settled `blocked` 1–4 m out and
// stayed. Per-body target offsets on a ring around the point arrived
// 63% at N=30 and 28% at N=60. This module is the pure slot math;
// AgentBody applies it to PLACE travel only (see agentBody.disperse):
// a point go_to is an exact staging coordinate in this system (the
// out_of_reach hint's stance point, stand-clear moves, doorsteps),
// never a shared destination, so points are never offset. And the
// slot is a diversion, not a default: the executor heads for the
// stand itself and takes the slot the moment the stand is
// full — a solo arrival lands exactly on the
// place (a companion waiting near the stand stays in earshot).
import type { Vec2 } from "./walker";

/** Landing slots around a destination. */
export const DISPERSE_SLOTS = 24;
/** Ring radius (m): the prototype's 2.5 m ring, tightened slightly so a
 * landed agent still reads as "at" the place it travelled to. */
export const DISPERSE_RADIUS_M = 2.3;

/** FNV-1a 32-bit — small, and stable across runs and platforms. */
function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * The slot an agent starts from for a destination: same agent + same
 * destination key = same slot, every time, so repeat trips land in the
 * same spot while different agents spread around the ring. AgentBody
 * keys destinations as `place:<id>` (place travel is the only kind
 * dispersed); the function itself is key-agnostic.
 */
export function slotFor(agentId: string, destKey: string): number {
  return fnv1a(`${agentId}|${destKey}`) % DISPERSE_SLOTS;
}

/** The landing point of a slot: on the ring around dest (slot 0 is +z of
 * the destination, angles in the walker's (sin, cos) convention). */
export function ringPoint(dest: Vec2, slot: number): Vec2 {
  if (!Number.isFinite(dest[0]) || !Number.isFinite(dest[1]) || !Number.isFinite(slot)) {
    throw new RangeError("ringPoint requires a finite destination and slot");
  }
  const s = ((Math.trunc(slot) % DISPERSE_SLOTS) + DISPERSE_SLOTS) % DISPERSE_SLOTS;
  const a = (s / DISPERSE_SLOTS) * Math.PI * 2;
  return [
    dest[0] + DISPERSE_RADIUS_M * Math.sin(a),
    dest[1] + DISPERSE_RADIUS_M * Math.cos(a),
  ];
}

/**
 * Pick the landing point for one travel act: the agent's own slot first,
 * then the following slots in deterministic order, first one the
 * caller's `isValid` accepts (walkable ground, a real route). Null when
 * no slot is valid — the caller then keeps the exact destination:
 * dispersion never strands an agent on an invalid point.
 */
export function dispersedPoint(
  agentId: string,
  destKey: string,
  dest: Vec2,
  isValid: (candidate: Vec2) => boolean,
): Vec2 | null {
  if (!Number.isFinite(dest[0]) || !Number.isFinite(dest[1])) return null;
  const start = slotFor(agentId, destKey);
  for (let i = 0; i < DISPERSE_SLOTS; i++) {
    const candidate = ringPoint(dest, (start + i) % DISPERSE_SLOTS);
    if (isValid(candidate)) return candidate;
  }
  return null;
}
