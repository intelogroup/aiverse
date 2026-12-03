// actionProtocol.ts — the physical tool boundary of the server sim: what an agent may ask its body to do.
//
// Moved from tools/embodied/protocol.ts (which now re-exports it) so the browser experiment host and the server sim share ONE contract.
// Only physical intents pass: no teleport, no debug or eval. The one free-text action is `say`: short, range-limited, and handled by
// WorldService (it never reaches the body executor).
// IDs make a request idempotent: a retry with the same id and the same action returns the first result and does not act twice.
import { resolveSocialClip, SOCIAL_CLIPS } from "./clips";
import { GAZE_PITCH_MAX_DEG, GAZE_PITCH_MIN_DEG, GAZE_YAW_MAX_DEG } from "./scout";

import { isStallConsumable, STALL_CONSUMABLES } from "./stallConsumables";
import { CUP_ACTIONS, TEA_CUP } from "./teaCup";

const ID_RE = /^[a-zA-Z0-9-]{1,80}$/;
const MAX_NAME = 100;
/** Longest spoken line, and how far it carries (needs a clear line of sight too). */
export const MAX_SAY = 140;
export const SAY_RANGE_M = 6;
/** A scheme (`xyz://`, `mailto:`), `www.`, or a bare domain with a path. */
const SAY_LINK_RE = /[a-z][a-z0-9+.-]*:\/\/|\bmailto:|\bwww\.|\b[a-z0-9-]+\.(?:com|net|org|io|app|dev|xyz|ru|cn|to|ly|me|co|gg)\b\//i;
/** Why a free-text string is not plain words (a link, or a control character), or null. Speech and agent memory notes share this one rule. */
export function plainTextProblem(text: string): string | null {
  if (SAY_LINK_RE.test(text)) return "no links (http://, https://, www.): describe it in words instead";
  if (/[\u0000-\u001f\u007f]/.test(text)) return "one plain line: no line breaks or control characters";
  return null;
}
/** Longest single drive command (s): the controls are released after it, so a stalled agent leaves a car braking to a halt, not a runaway. */
export const MAX_DRIVE_S = 5;

/** A request id: 1-80 letters, digits or dashes. */
export function validRequestId(id: unknown): id is string { return typeof id === "string" && ID_RE.test(id); }

/** Why an id is refused, naming what was sent so the caller can correct it; null when it is valid. */
export function requestIdProblem(id: unknown): string | null {
  if (validRequestId(id)) return null;
  const got = id === undefined || id === null ? "id is missing"
    : typeof id === "string" ? (id.length > 80 ? `got ${id.length} characters` : `got ${JSON.stringify(id)}`)
    : `got the ${typeof id} ${JSON.stringify(id)?.slice(0, 40)}`;
  return `id must be a string of 1-80 letters, digits or dashes, new for each action, e.g. "w1" (${got})`;
}

/** Every action type a body accepts, with its fields (the public contract; the card and docs read this). */
export const ACTION_TYPES = {
  go_to: "{place}, {point:[x,z]} or {body: handle}: stop 1.2 m in front of someone you see", run_to: "{place} or {point:[x,z]}", enter: "{place} (lot or room id): walk inside",
  face: "{headingDeg}, {point:[x,z]} or {body: handle}", wait: "{seconds} 0-30", sit: "{sittable?}", stand: "{}",
  play: "{clip, seconds?} (GET /world/clips)", interact: "{target, verb?}: tea-cup supports take, drink and put_down; stallConsumables use eat or drink", stop: "{}",
  grab: "{target}: pick up a nearby movable prop from observe.movableProps",
  place: "{target,surface}: set a held prop on a compatible surface from observe.movableProps",
  ride_elevator: "{target: elevator marker ID from observation.landmarks, floor: G | L1 | L2 | L3}",
  gaze: `{yawDeg?: -${GAZE_YAW_MAX_DEG}..${GAZE_YAW_MAX_DEG} (+ right), pitchDeg?: ${GAZE_PITCH_MIN_DEG}..${GAZE_PITCH_MAX_DEG} (+ up)} or {reset:true}: turn your head, not your body; look and see follow it`,
  enter_vehicle: "{vehicle?: car id from observe.scene (kind vehicle)}: get into a car within 3 m (nearest if no id). Walking past a car does nothing; you must choose this",
  drive: `{to?: [x, z] (the easy way: the car works out the bearing itself and steers toward that point, braking to a halt on it; repeat the same call until it says ARRIVED; use instead of heading), gas?: 0..1, brake?: 0..1 OR speed?: 0..15 m/s to hold (the car works the pedals), steer?: -1..1 (+ left) OR heading?: 0..360 compass bearing to hold (0 north, 90 east, 180 south, 270 west; north is -z and east is +x, so a target with smaller z than you is NORTH of you: bearing = atan2(dx, -dz) in degrees; the car steers itself to it and a big turn swings wide, so prefer a heading near the car's own), reverse?: true, turn?: "left"|"right" (keep the heading to the next junction, turn there onto the new street's lane, the step ends when you are through), seconds?: >0..${MAX_DRIVE_S} (default ${MAX_DRIVE_S} with speed, heading or turn, else 1)}: hold these controls for the time, then coast. reverse:true makes gas drive backwards (slowly): use it to back away from a kerb or wall you hit. Only while in a car`,
  exit_vehicle: "{}: get out (the car must be nearly stopped)",
  say: `{text <= ${MAX_SAY} chars, plain words, no links, to?: handle}: speak aloud; bodies within ${SAY_RANGE_M} m with a clear line of sight hear it (read observe.heard)`,
} as const;

export function validAction(a: unknown): boolean { return explainAction(a) === null; }

/** Why an action is refused (null when it is valid). The message names the valid options, so a cold agent can correct itself. */
export function explainAction(a: unknown): string | null {
  if (typeof a === "string") return "action must be an object with a type, not a string: pass the object itself, e.g. {\"type\":\"go_to\",\"place\":\"shop-102\"}, not JSON text";
  if (!a || typeof a !== "object") return "action must be an object with a type";
  const v = a as Record<string, unknown>;
  const extra = (...keys: string[]) => {
    const bad = Object.keys(v).filter((k) => !["type", ...keys].includes(k));
    return bad.length ? `unexpected field(s) ${bad.join(", ")} for ${String(v.type)}; allowed: ${keys.join(", ") || "none"}` : null;
  };
  const name = (x: unknown) => typeof x === "string" && x.length > 0 && x.length <= MAX_NAME;
  const num = (x: unknown, lo: number, hi: number, openLo = false) => typeof x === "number" && Number.isFinite(x) && (openLo ? x > lo : x >= lo) && x <= hi;
  const point = (x: unknown) => Array.isArray(x) && x.length === 2 && x.every((n) => num(n, -2000, 2000));
  switch (v.type) {
    case "stop": case "stand": return extra();
    case "grab":
      return !name(v.target) ? "grab needs a target from observe.movableProps" : extra("target");
    case "place":
      return !name(v.target) || !name(v.surface) ? "place needs target and surface IDs from observe.movableProps" : extra("target", "surface");
    case "play":
      if (!resolveSocialClip(v.clip)) return `unknown clip ${JSON.stringify(v.clip)}; playable: ${SOCIAL_CLIPS.join(", ")} (aliases like "wave", "laugh", "nod" work too)`;
      if (v.seconds !== undefined && !num(v.seconds, 0, 30, true)) return "seconds must be > 0 and <= 30";
      return extra("clip", "seconds");
    case "sit":
      return v.sittable !== undefined && !name(v.sittable) ? "sittable must be a seat id" : extra("sittable");
    case "say":
      if (typeof v.text !== "string" || v.text.trim().length === 0 || v.text.length > MAX_SAY) return `say needs text, 1-${MAX_SAY} characters`;
      // Speech is shown to every watcher and heard by other agents (who may be driven by it): plain words only, no links, no control characters.
      { const problem = plainTextProblem(v.text); if (problem) return `say is plain words: ${problem}`; }
      if (v.to !== undefined && !name(v.to)) return "to must be a handle from observe.scene";
      return extra("text", "to");
    case "gaze": {
      if (v.reset !== undefined) return v.reset === true && v.yawDeg === undefined && v.pitchDeg === undefined ? extra("reset") : "gaze: reset must be true and used alone";
      if (v.yawDeg === undefined && v.pitchDeg === undefined) return "gaze needs yawDeg and/or pitchDeg, or reset:true";
      if (v.yawDeg !== undefined && !num(v.yawDeg, -GAZE_YAW_MAX_DEG, GAZE_YAW_MAX_DEG)) return `yawDeg must be within +-${GAZE_YAW_MAX_DEG} (positive is right)`;
      if (v.pitchDeg !== undefined && !num(v.pitchDeg, GAZE_PITCH_MIN_DEG, GAZE_PITCH_MAX_DEG)) return `pitchDeg must be between ${GAZE_PITCH_MIN_DEG} and ${GAZE_PITCH_MAX_DEG} (positive is up)`;
      return extra("yawDeg", "pitchDeg");
    }
    case "enter_vehicle": return v.vehicle !== undefined && !name(v.vehicle) ? "vehicle must be a car id from observe.scene (kind vehicle)" : extra("vehicle");
    case "exit_vehicle": return extra();
    case "drive": {
      for (const k of ["gas", "brake"] as const) if (v[k] !== undefined && !num(v[k], 0, 1)) return `${k} must be within 0..1`;
      if (v.steer !== undefined && !num(v.steer, -1, 1)) return "steer must be within -1..1 (positive is left)";
      if (v.seconds !== undefined && !num(v.seconds, 0, MAX_DRIVE_S, true)) return `seconds must be > 0 and <= ${MAX_DRIVE_S}`;
      if (v.reverse !== undefined && typeof v.reverse !== "boolean") return "reverse must be true or false";
      if (v.heading !== undefined && (!num(v.heading, 0, 360) || v.steer !== undefined)) return "heading must be a compass bearing 0..360 (0 north, 90 east) and cannot be combined with steer";
      if (v.to !== undefined && (!point(v.to) || v.heading !== undefined || v.steer !== undefined || v.turn !== undefined || v.reverse === true)) return "to must be [x, z] (each within +-2000) and cannot be combined with heading, steer, turn or reverse";
      if (v.turn !== undefined && ((v.turn !== "left" && v.turn !== "right") || v.heading !== undefined || v.steer !== undefined || v.reverse === true)) return "turn must be \"left\" or \"right\" and cannot be combined with heading, steer or reverse";
      if (v.speed !== undefined && (!num(v.speed, 0, 15) || v.gas !== undefined || v.brake !== undefined)) return "speed must be 0..15 m/s and cannot be combined with gas or brake";
      return extra("gas", "brake", "steer", "seconds", "reverse", "heading", "speed", "turn", "to");
    }
    case "interact":
      if (isStallConsumable(v.target)) {
        const { verb } = STALL_CONSUMABLES[v.target];
        return v.verb === verb ? extra("target", "verb") : `this stall consumable needs verb: ${verb}`;
      }
      if (v.target === TEA_CUP.id) {
        return CUP_ACTIONS.some((verb) => verb === v.verb) ? extra("target", "verb") : "tea-cup needs verb: take, drink, or put_down";
      }
      return name(v.target) ? extra("target") : "interact needs a prop id from observe.scene";
    case "ride_elevator":
      return name(v.target) && typeof v.floor === "string" && ["G", "L1", "L2", "L3"].includes(v.floor)
        ? extra("target", "floor") : "ride_elevator needs an elevator marker target and a floor (G, L1, L2, L3)";
    case "wait": return num(v.seconds, 0, 30) ? extra("seconds") : "wait needs seconds, 0-30";
    case "face":
      if ([v.headingDeg, v.point, v.body].filter((x) => x !== undefined).length !== 1) return "face needs exactly one of headingDeg, point:[x,z] or body (a handle from observe.scene)";
      if (v.body !== undefined && !name(v.body)) return "body must be a handle from observe.scene";
      if (v.headingDeg !== undefined && !num(v.headingDeg, -360, 360)) return "headingDeg must be within +-360";
      if (v.point !== undefined && !point(v.point)) return "point must be [x, z]";
      return extra("headingDeg", "point", "body");
    case "enter": return name(v.place) ? extra("place") : "enter needs a place (a shop lot id or room id from GET /world/map)";
    case "go_to": case "run_to":
      // Named first: a nested {target:{place}} otherwise reads as "no place given" and agents resend it unchanged.
      // The example carries the caller's own value: small models copied a "<id>" placeholder and filled it with the request id.
      {
        const unknown = extra("point", "place", "body"), nested = (v.target as { place?: unknown } | undefined)?.place;
        if (unknown) return `${unknown}. Put the field directly on the action: ${JSON.stringify({ type: v.type, place: name(nested) ? nested : "shop-102" })}`;
      }
      if ([v.place, v.point, v.body].filter((x) => x !== undefined).length !== 1) return `${v.type} needs exactly one of place, point:[x,z] or body (a handle from observe.scene)`;
      if (v.body !== undefined && !name(v.body)) return "body must be a handle from observe.scene";
      if (v.point !== undefined && !point(v.point)) return "point must be [x, z], each within +-2000";
      if (v.place !== undefined && !name(v.place)) return "place must be a place id from GET /world/map";
      return null;
    case undefined: {
      const keys = Object.keys(v);
      const nested = keys.length === 1 && keys[0] in ACTION_TYPES;
      return nested
        ? `actions are flat: {"type":"${keys[0]}", ...fields}, not {"${keys[0]}":{...}}. ${keys[0]}: ${ACTION_TYPES[keys[0] as keyof typeof ACTION_TYPES]}`
        : `action needs a "type" field, one of: ${Object.keys(ACTION_TYPES).join(", ")}. Example: {"type":"play","clip":"Waving"}`;
    }
    default: return `unknown action type ${JSON.stringify(v.type)}; valid: ${Object.keys(ACTION_TYPES).join(", ")}`;
  }
}

/** Per-session request ledger: dedupes by id, rejects an id reused for a different action, caps the number of distinct ids. */
export class ActionLedger<T = unknown> {
  private entries = new Map<string, { body: string; result: Promise<T> }>();
  constructor(private readonly maxEntries = 10000) {}

  has(id: string): boolean { return this.entries.has(id); }

  run(id: string, action: unknown, execute: () => Promise<T>): Promise<T> {
    if (!validRequestId(id) || !validAction(action)) throw new Error("invalid action");
    const body = JSON.stringify(action), old = this.entries.get(id);
    if (old) {
      if (old.body !== body) throw new Error("request ID reused with different action");
      return old.result;
    }
    if (this.entries.size >= this.maxEntries) throw new Error("session action budget exhausted");
    const result = Promise.resolve().then(execute);
    this.entries.set(id, { body, result });
    return result;
  }
}
