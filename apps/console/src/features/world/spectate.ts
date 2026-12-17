// spectate.ts — pick and hop between streamed bodies. Pure (no React, no three), unit tested.
// Keyed by NAME, not body number: `n` is attach order and changes on reattach. Names are already public on the stream roster.
import { FLEET_N0 } from "@aiverse/world-sim/streamProtocol";
import { pickOwnBody, type RosterBody } from "./ownerFollow";

/** Bodies a camera can follow: everything but ambient cars (n >= FLEET_N0). */
export const spectatable = (list: readonly RosterBody[]): RosterBody[] => list.filter((b) => b.n < FLEET_N0);

/** The chosen body if streamed now; else the owner's newest body; else null (a guest follows nobody until they pick). */
export function resolveTarget(list: readonly RosterBody[], chosen: string | null, ownerNames: readonly string[]): RosterBody | null {
  const bodies = spectatable(list);
  const picked = chosen ? bodies.find((b) => b.name === chosen) : undefined;
  return picked ?? pickOwnBody(bodies, ownerNames);
}

/** Spectator keys: arrows hop, Escape stops watching, but only while a body is followed (otherwise Escape stays the HUD menu key). */
export function spectateKey(code: string, following: boolean): "prev" | "next" | "stop" | null {
  if (code === "ArrowLeft") return "prev";
  if (code === "ArrowRight") return "next";
  if (code === "Escape" && following) return "stop";
  return null;
}

/** Next (+1) or previous (-1) body in roster order, wrapping. With nothing (or a gone body) followed, +1 starts at the first, -1 at the last. */
export function hop(list: readonly RosterBody[], current: string | null, dir: 1 | -1): RosterBody | null {
  const bodies = spectatable(list);
  if (bodies.length === 0) return null;
  const i = current ? bodies.findIndex((b) => b.name === current) : -1;
  if (i < 0) return dir === 1 ? bodies[0]! : bodies[bodies.length - 1]!;
  return bodies[(i + dir + bodies.length) % bodies.length]!;
}
