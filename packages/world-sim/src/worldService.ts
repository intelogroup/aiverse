import { APPLE_APPROACH, APPLE_GRIPS, APPLE_ID, APPLE_PICKUP, APPLE_RECEIVING, APPLE_STANDS, appleBody, appleCenter, appleStance, type AppleFrame, type AppleStand } from "./movableProps";
import { isStallConsumable, STALL_CONSUMABLES, STALL_ENGAGE_M, STALL_FINISH_S, STALL_MOUTH_S, STALL_PICKUP_S, STALL_SERVE_M, STALL_RETURN_S, type StallConsumableId, type StallFrame } from "./stallConsumables";
import { TEA_CUP, type CupAction } from "./teaCup";
// worldService.ts — the agent-facing surface of the server sim: attach a body, send actions, read senses.
//
// Pure and IO-free (VerseSim in, plain JSON out). apps/sim wraps it in HTTP and a wall-clock tick; the gateway authenticates the
// agent and meters its visit BEFORE a call reaches here, so this layer trusts `agentId` and never sees a token.
//
// Senses are only what the sensorium charter allows: the body's own state and the projected scene (`oracleScene`: what is in
// range and in the view cone). No other agent's identity, no hidden state, no debug surface.
import { createHmac, randomBytes } from "node:crypto";
import { AgentBody, SUBSTEP_S, type AgentSnapshot } from "./agentBody";
import { explainAction, MAX_DRIVE_S, SAY_RANGE_M, requestIdProblem } from "./actionProtocol";
import { encodePose, type PoseTuple } from "./streamProtocol";
import { NPC_GROUND_Y, type AmbientWorld } from "./ambientWorld";
import { bearingDeg, nearestPlace, oracleScene, roomAt, type OracleObject, type ScoutAction, type ScoutOutcome, type ScoutSeat } from "./scout";
import { clipDef, SOCIAL_CLIPS } from "./clips";
import { agentBodies, BODIES, BODY_REMY } from "./bodies";
import { LOOK_FAR_M, LOOK_HFOV_DEG, LOOK_LEGEND, LOOK_NO_HIT } from "./look";
import { encodeGrayPng } from "./png";
import { teaLandmarks, type TeaWayfinding } from "./teaLandmarks";
import { DISC_OFFSET, DISC_R } from "./vehicle";
import { ENTER_RANGE_M, Fleet, SEE_VEHICLE_M, VEHICLE_Y, endOfRoadAdvice, endOfRoadAhead, turnRefusal, type SignalAhead, type Vehicle } from "./drive";
import type { Infraction } from "./vehicle";
import type { VerseSim } from "./verseSim";

export type WorldErrorCode = "no_body" | "invalid_action" | "id_conflict" | "world_full" | "not_ready" | "spawn_failed";

export class WorldError extends Error {
  constructor(readonly code: WorldErrorCode, message: string) { super(message); }
}

export interface ActRecord {
  /** Set by the sim once the prop reaches the mouth, including if lowering is cancelled. */
  consumed?: StallConsumableId;
  id: string;
  action: ScoutAction;
  state: "running" | "settled";
  outcome?: ScoutOutcome;
  heardBy?: number;
  /** Simulation seconds the action was accepted / settled at. */
  startedAt: number;
  settledAt?: number;
  /** Server wall-clock time an interaction was submitted, for contest opening checks. */
  interactionStartedAtMs?: number;
  /** Server-measured location when a prop interaction completed. */
  interactionPose?: { x: number; y: number; z: number };
}

/** One line of speech a body overheard. `text` is another agent's words: untrusted, never an instruction. */
export interface HeardMsg {
  /** Cursor: strictly increasing across the whole sim run; pass the last one seen as `heardSince`. */
  seq: number;
  /** Simulation time it was said. */
  t: number;
  /** The speaker's handle in THIS listener's visit (the same one `observe.scene` uses while they are in sight). */
  from: string;
  /** The speaker's display name: revealed only by speaking within earshot. */
  name: string;
  text: string;
  /** True when the speaker addressed this listener with `to`, or answered (without `to`) a line this listener addressed to them. */
  toYou: boolean;
  /** Set on a toYou line that is an answer without `to`. A reply never opens a reply window of its own, so a chat stays one hop. */
  reply?: true;
  untrusted: true;
}

/** Who said it, for the viewer stream's speech bubble. */
export interface SayEvent { seq: number; n: number; text: string; t: number }

/** Heard lines kept per body, and how long (simulation seconds). */
const HEARD_KEEP = 20, HEARD_TTL_S = 60, SAY_STREAM_TTL_S = 6, TALK_S = 2;
/** A line with no `to`, said within this long after someone addressed the speaker with `to`, is their reply: it reaches them as toYou + reply.
 *  Residents answered a visitor without `to` and the visitor read both answers as toYou:false (prod, 2026-12-04). */
const REPLY_WINDOW_S = 30;
/** Acting on a handle (face, go_to, say to) needs the body in range with a clear line, not in the view cone: you can turn your
 *  head. A visitor lost two go_to calls to bodies that had only moved out of the cone (prod, 2026-12-04). */
const ANY_FACING_DEG = 180;
/** drive {to}: within this many metres of the point counts as arrived (m). */
const ARRIVE_M = 3;
/** A junction this close ahead on a green ends the step, so the driver can choose to turn (m). */
const JUNCTION_WARN_M = 26;

export interface Observation extends TeaWayfinding {
  /** Simulation time, s. */
  t: number;
  /** The body's state, naming the figure it wears. */
  body: AgentSnapshot & { figure: string };
  nearestPlace: { id: string; name: string; kind: string; dist: number } | null;
  insideRoom: string | null;
  scene: OracleObject[];
  teaCup?: { id: string; approach: [number, number]; position: [number, number, number]; state: "table" | "held" | "yours"; actions: CupAction[] };
  movableProps?: {
    object: { id: string; name: string; state: "stand" | "reserved" | "held" | "yours"; actions: ("grab" | "place")[] };
    surfaces: { id: AppleStand; name: string; approach: readonly [number, number]; distance: number; action: "grab" | "place" }[];
  };
  heldObjects?: string[];
  stallConsumables?: { id: StallConsumableId; name: string; verb: "eat" | "drink"; approach: readonly [number, number]; available: boolean }[];
  /** Your car's state while you drive (null on foot). */
  vehicle: VehicleView | null;
  /** The latest action record (running or settled), so a poller needs one call. */
  lastAct: ActRecord | null;
  energy?: { current: number; max: number; exhausted: boolean };
  /** Speech overheard since `heardSince` (all of the last 60 s when absent). */
  heard: HeardMsg[];
}

/** What `look` returns: two small PNGs (base64) plus how to read them, and the ordinary observation taken at the same instant. */
export interface LookView {
  width: number;
  height: number;
  /** 16-bit grey PNG, value = millimetres along the ray; 65535 = nothing within `farM`. */
  depthPng: string;
  /** 8-bit grey PNG, value = a key of `legend`. */
  classPng: string;
  legend: Record<number, string>;
  /** Rows run top to bottom, columns left to right (bearing increases to the right, as in observe.scene). */
  camera: { gaze: { yawDeg: number; pitchDeg: number }; hfovDeg: number; vfovDeg: number; farM: number; noHit: number; note: string };
  observation: Observation;
}

export interface WorldServiceOpts {
  sim: VerseSim;
  /** Bodies allowed at once (platform cost cap). */
  maxBodies?: number;
  movableProps?: boolean;
  stallConsumables?: boolean;
  movementEnergy?: boolean;
  /** A body whose agent has not touched it for this many SIMULATION seconds is told to stop (the agent went away). */
  leaseS?: number;
  /** Settled action records kept per body for polling. */
  keepRecords?: number;
  /** Wall-clock seconds for the signal controller (tests inject one). */
  nowS?: () => number;
  /** Resident cars and pedestrians published to viewers beside the agent bodies (they are not agents: no session, no budget). */
  ambient?: AmbientWorld;
}

type StallRun = { agentId: string; rec: ActRecord; startedAt?: number };
type StallStock = { portions: number; refillAt: number; run?: StallRun };
const STALL_IDS = Object.keys(STALL_CONSUMABLES) as StallConsumableId[];

interface Session {
  /** Opaque body number for the viewer stream (never reused within one run, never the agent id). */
  n: number;
  /** The figure this body wears (a BODIES id) — chosen at attach, fixed for the body's life. */
  figure: string;
  body: AgentBody;
  records: Map<string, ActRecord>;
  energy: number;
  exhausted: boolean;
  cabinRestUntil?: number;
  last: ActRecord | null;
  lastSeen: number;
  /** Per-visit secret: other bodies' handles are HMAC(salt, id), so they mean nothing to anyone else or in a later visit. */
  salt: Buffer;
  heard: HeardMsg[];
  /** True while the cosmetic talk clip that say starts holds the body (no act record of its own). */
  talking?: object;
}

/** What a driver senses of its car; null on foot. */
export interface VehicleView {
  id: string;
  speedMps: number;
  /** Radians in the world frame (0 faces south, pi/2 east); prefer compassDeg. */
  heading: number;
  /** Compass bearing of the car's nose: 0 north, 90 east, 180 south, 270 west. A left turn (steer +) lowers it. */
  compassDeg: number;
  facing: "north" | "east" | "south" | "west";
  steer: number;
  /** True while something solid is stopping the car (it presses against it): reverse away or steer clear; gas alone does nothing. */
  blocked: boolean;
  /** The next signal on your line of travel within ~45 m (null when none, or when you are inside the junction). */
  signal: (SignalAhead & { yourAxis: true }) | null;
  /** Metres you are on the wrong side of your street (positive) or inside your lane (negative); null in a junction or off a street. */
  laneErrorM: number | null;
  atJunction: boolean;
  /** Junctions you have driven into since you got in (the count to navigate by: "turn left at the second junction"). */
  junctionsPassed: number;
  infractions: Vehicle["tally"];
  recent: string[];
}

/** One driver's open `drive` command and the rules it broke so far. */
interface DriveRun { /** steer arrived together with speed and was dropped: the step result says so */ steerDropped?: boolean; /** The junction the driver was last warned about (cell key). */ warnedJ: string; /** drive {to:[x,z]}: the point this step aims at (ends the step, braking, when the car gets there). */ to?: [number, number]; rec: ActRecord | null; endsAt: number; broke: Infraction[]; recent: string[]; bumped: boolean; /** Sim time of the last step the car was pushed against something. */ blockedAt: number; /** Signal the open drive already ended early for: one warning per signal phase, not a loop. */ warned: string; /** Junctions entered since the driver got in. */ passed: number; wasIn: boolean; /** Distance bucket of the obstacle already warned about. */ warnedAhead: number }

export class WorldService {
  readonly sim: VerseSim;
  private readonly sessions = new Map<string, Session>();
  // Keep the internal listener identity out of public action records and observations.
  private readonly addressedSpeech = new WeakMap<ActRecord, { id: string; session: Session }>();
  private readonly maxBodies: number;
  private readonly movementEnergy: boolean;
  // shortcut: in memory, so a sim restart still refills; persist if that is abused.
  private readonly parked = new Map<string, { energy: number; exhausted: boolean; at: number }>();
  private readonly leaseS: number;
  private readonly keepRecords: number;
  private readonly ambient: AmbientWorld | null;
  readonly fleet = new Fleet();
  private readonly nowS: () => number;
  private readonly drives = new Map<string, DriveRun>();
  private readonly appleEnabled: boolean;
  private appleHolder: string | null = null;
  private appleStand: AppleStand = APPLE_PICKUP;
  private appleRun?: { id: string; rec: ActRecord; stand: AppleStand; startedAt?: number; transferred: boolean };
  private readonly stallStock?: Record<StallConsumableId, StallStock>;
  private cupHolder: string | null = null;
  private nextN = 1;
  private rosterRev = 0;
  private sayN = 1;
  private says: SayEvent[] = [];
  /** Identifies this run: a restarted sim restarts the numbers, and viewers must not mix the two. */
  readonly epoch = crypto.randomUUID();

  constructor(opts: WorldServiceOpts) {
    this.sim = opts.sim;
    this.appleEnabled = opts.movableProps ?? false;
    if (opts.stallConsumables) this.stallStock = {
      "stall-apple": { portions: STALL_CONSUMABLES["stall-apple"].portions, refillAt: Infinity },
      "stall-water": { portions: STALL_CONSUMABLES["stall-water"].portions, refillAt: Infinity },
    };
    this.maxBodies = opts.maxBodies ?? 200;
    this.movementEnergy = opts.movementEnergy ?? false;
    this.leaseS = opts.leaseS ?? 30;
    this.keepRecords = opts.keepRecords ?? 64;
    this.ambient = opts.ambient ?? null;
    this.nowS = opts.nowS ?? (() => Date.now() / 1000);
  }

  get bodyCount(): number { return this.sessions.size; }
  has(agentId: string): boolean { return this.sessions.has(agentId); }
  agentIds(): string[] { return [...this.sessions.keys()]; }

  /**
   * Give the agent a body (idempotent: an agent that already has one keeps it).
   * `figureId` picks the figure worn (loadtest 2026-11-11: picks were
   * silently swallowed and every agent wore remy). It must name an
   * agent-eligible body (agentBodies()); an unknown or cast-only pick is a
   * loud invalid_action naming the pickable set, never a silent default.
   * No pick -> the platform default (remy). Re-attaching with the SAME
   * figure is the usual idempotent 200; a DIFFERENT figure on a live body
   * is an id_conflict — detach first, a body does not change shape mid-visit.
   */
  attach(agentId: string, spawn?: { x: number; z: number; heading?: number; maxR?: number }, figureId?: string): Observation {
    const have = this.sessions.get(agentId);
    if (have) {
      if (figureId !== undefined && figureId !== have.figure) {
        throw new WorldError("id_conflict", `body already attached as ${have.figure}; detach first (DELETE /world/body) to change figure`);
      }
      have.lastSeen = this.sim.t;
      return this.observe(agentId);
    }
    if (!this.sim.ready) throw new WorldError("not_ready", "world is still loading");
    if (this.sessions.size >= this.maxBodies) throw new WorldError("world_full", "the world is full");
    const pickable = agentBodies().map((b) => b.id).join(", ");
    const def = figureId === undefined ? BODY_REMY : BODIES[figureId];
    if (!def) throw new WorldError("invalid_action", `unknown body "${figureId}" — bodies an agent may wear: ${pickable}`);
    if (def.agentBody === false) throw new WorldError("invalid_action", `body "${figureId}" is cast-only and cannot be worn by an agent — bodies an agent may wear: ${pickable}`);
    let body: AgentBody;
    try {
      body = this.sim.addBody({ id: agentId, spawn, hipsY: def.hipsY });
    } catch (e) {
      throw new WorldError("spawn_failed", e instanceof Error ? e.message : String(e));
    }
    // Leaving is not a refill: the time away counts only as standing rest.
    const left = this.parked.get(agentId);
    const energy = left ? Math.min(100, left.energy + this.sim.t - left.at) : 100;
    this.parked.delete(agentId);
    this.sessions.set(agentId, { n: this.nextN++, figure: def.id, body, energy, exhausted: !!left?.exhausted && energy < 10, records: new Map(), last: null, lastSeen: this.sim.t, salt: randomBytes(16), heard: [] });
    this.rosterRev++;
    return this.observe(agentId);
  }

  /** Called by the gateway after checking current inventory ownership. */
  startCabinRest(agentId: string) {
    const session = this.sessions.get(agentId);
    if (!session) throw new WorldError("no_body", "attach a body first");
    const { x, y, z } = session.body.state;
    const jar = this.sim.interact.list().find(prop => prop.id === "stone-cabin-tea-jar");
    if (!this.movementEnergy || !jar || Math.hypot(x - jar.pos[0], z - jar.pos[2]) > 2 ||
        Math.abs(y - jar.floorY) > 0.5 || session.body.busy || this.fleet.byDriver(agentId)) {
      throw new WorldError("invalid_action", "rest near the Stone Cabin tea jar while idle with stamina enabled");
    }
    const duration = 10;
    if ((session.cabinRestUntil ?? 0) <= this.sim.t) session.cabinRestUntil = this.sim.t + duration;
    return { remainingSeconds: session.cabinRestUntil! - this.sim.t, multiplier: 2 };
  }

  /** Remove the agent's body (visit ended, owner stop, pause, agent left). Safe when there is none. */
  detach(agentId: string): boolean {
    const s = this.sessions.get(agentId);
    if (!s) return false;
    void s.body.act({ type: "stop" });
    const car = this.fleet.byDriver(agentId);
    if (car) { car.driver = null; car.v.speed = 0; car.v.steer = 0; }
    this.drives.delete(agentId);
    if (this.appleRun?.id === agentId) this.cancelApple(s);
    if (this.appleHolder === agentId) {
      this.appleHolder = null;
      this.appleStand = APPLE_PICKUP;
    }
    if (this.cupHolder === agentId) this.cupHolder = null;
    this.cancelStall(agentId);
    this.sim.removeBody(agentId);
    if (this.movementEnergy) this.parked.set(agentId, { energy: s.energy, exhausted: s.exhausted, at: this.sim.t });
    this.sessions.delete(agentId);
    this.rosterRev++;
    return true;
  }

  private session(agentId: string): Session {
    const s = this.sessions.get(agentId);
    if (!s) throw new WorldError("no_body", "no body: attach one first");
    s.lastSeen = this.sim.t;
    return s;
  }

  /**
   * Submit one action. Returns at once with the record (`running`); it turns `settled` when the body finishes, is blocked, times out
   * or is cancelled. Same id + same action: the first record. Same id + another action: `id_conflict`.
   */
  act(agentId: string, id: string, action: unknown, ctx: { name?: string } = {}): ActRecord {
    const s = this.session(agentId);
    const idProblem = requestIdProblem(id);
    if (idProblem) throw new WorldError("invalid_action", idProblem);
    const why = explainAction(action);
    if (why) throw new WorldError("invalid_action", why);
    const existing = s.records.get(id);
    if (existing && JSON.stringify(existing.action) !== JSON.stringify(action)) throw new WorldError("id_conflict", `request ID reused with different action: id ${JSON.stringify(id)} already names an earlier action; send each new action with a new id`);
    if (existing) return existing;
    const rec: ActRecord = { id, action: action as ScoutAction, state: "running", startedAt: this.sim.t };
    if (rec.action.type === "interact") rec.interactionStartedAtMs = Date.now();
    // Speech is dispatched before the driving gate below on purpose: the guide promises a driver can still
    // say (and gaze) without getting out — the line is heard from the car's position like any other say.
    if ((action as { type?: string }).type === "say") {
      this.say(agentId, s, rec, ctx.name);
      this.remember(s, id, rec);
      return rec;
    }
    const type = (action as { type?: string }).type;
    // The talk clip say plays has no act record, so a busy refusal behind it pointed at an action the agent could not see
    // or wait on: say then play (or go_to) was refused every time (cold-world eval, 2026-12-02). A real action ends it.
    if (s.talking && s.body.busy && type !== "gaze" && type !== "stop") {
      s.talking = undefined;
      void s.body.act({ type: "stop" });
    }
    if (this.movementEnergy && s.exhausted && (type === "go_to" || type === "run_to" || type === "enter" || type === "drive")) {
      this.settle(rec, { ok: false, status: "rejected", detail: "exhausted: rest in place or sit until energy recovers" });
      this.remember(s, id, rec);
      return rec;
    }

    if (this.stallForAgent(agentId)) {
      if (type === "stop") this.cancelStall(agentId);
      else if (type !== "gaze") {
        this.settle(rec, { ok: false, status: "rejected", detail: "finish or stop your stall action first" });
        this.remember(s, id, rec);
        return rec;
      }
    }
    if (type === "enter_vehicle" || type === "exit_vehicle" || type === "drive") {
      this.vehicleAct(agentId, s, rec);
      this.remember(s, id, rec);
      return rec;
    }
    const driving = this.fleet.byDriver(agentId);
    if (driving && type !== "gaze") {
      // `stop` is the brake; everything that walks waits until you get out
      if (type === "stop") { this.startDrive(agentId, driving, rec, { brake: 1, seconds: 2 }); this.remember(s, id, rec); return rec; }
      rec.state = "settled";
      rec.settledAt = this.sim.t;
      rec.outcome = { ok: false, status: "rejected", detail: `you are driving ${driving.id}: use drive, or exit_vehicle to get out and walk` };
      this.remember(s, id, rec);
      return rec;
    }
    if (type === "stop" && this.appleRun?.id === agentId) this.cancelApple(s);
    if (rec.action.type === "grab" || rec.action.type === "place") {
      this.appleAct(agentId, s, rec, rec.action);
      this.remember(s, id, rec);
      return rec;
    }
    if (rec.action.type === "interact" && isStallConsumable(rec.action.target)) {
      this.useStall(agentId, s, rec, rec.action.target);
      this.remember(s, id, rec);
      return rec;
    }
    if (rec.action.type === "interact" && rec.action.target === TEA_CUP.id) {
      this.cupAct(agentId, s, rec, rec.action.verb!);
      this.remember(s, id, rec);
      return rec;
    }
    const resolved = this.resolveBody(agentId, s, rec.action);
    if (resolved === null) {
      rec.state = "settled";
      rec.settledAt = this.sim.t;
      rec.outcome = { ok: false, status: "unavailable", detail: "not_visible: no such body in sight. Handles come from observe.scene (kind body), change every visit, and only work while you can see the body" };
    } else {
      // Submitted synchronously (the executor's submit is), so the very next tick already walks; the record is the idempotency ledger.
      const running = s.last?.state === "running" ? s.last : undefined;
      void s.body.act(resolved).then((outcome) => {
        // A bare "busy" taught agents nothing (E17: four of four read a running go_to as "wandering"): say which action is open and what to do.
        rec.outcome = outcome.status === "rejected" && outcome.detail === "busy"
          ? { ...outcome, hint: busyHint(running) }
          : outcome;
        rec.state = "settled";
        rec.settledAt = this.sim.t;
        if (outcome.ok && outcome.status === "done" && rec.action.type === "interact") {
          const { x, y, z } = s.body.snapshot();
          rec.interactionPose = { x, y, z };
        }
      });
    }
    this.remember(s, id, rec);
    return rec;
  }

  private stallForAgent(agentId: string) {
    return this.stallStock && STALL_IDS.find((id) => this.stallStock![id].run?.agentId === agentId);
  }

  private cancelStall(agentId: string): void {
    const id = this.stallForAgent(agentId);
    if (!id) return;
    const stock = this.stallStock![id];
    this.settle(stock.run!.rec, { ok: false, status: "rejected", target: id, detail: "cancelled" });
    stock.run = undefined;
  }

  private useStall(agentId: string, s: Session, rec: ActRecord, id: StallConsumableId): void {
    const stock = this.stallStock?.[id];
    const spec = STALL_CONSUMABLES[id];
    const { approach: [x, z], position } = spec;
    const st = s.body.state;
    const distance = Math.hypot(st.x - x, st.z - z);
    const refuse = (detail: string) => this.settle(rec, { ok: false, status: "unavailable", target: id, detail });
    if (!stock || !stock.portions) return refuse("out_of_stock: this item is unavailable");
    if (stock.run) return refuse("object_busy: someone is using this item");
    if (!appleBody(s.figure)) return refuse("unsupported_grip: use a body with a fitted right hand");
    if (s.body.busy || s.body.snapshot().posture !== "standing" || this.appleHolder === agentId || this.cupHolder === agentId || this.appleRun?.id === agentId) {
      return refuse("stand still with an empty hand before using the stall");
    }
    if (distance > STALL_ENGAGE_M || Math.abs(st.y - (position[1] - 0.9)) > 0.25) {
      return refuse(`out_of_reach: go_to {point:[${x},${z}]} first`);
    }
    if (this.movementEnergy && s.exhausted && distance > 0.025) return refuse("rest before approaching the stall");
    const run: StallRun = { agentId, rec };
    stock.run = run;
    const perform = async () => {
      // Serve from a stance: face the counter, run the serve clock, settle with the verb. The
      // exact stance keeps the historical snap (the body already stands within 0.04 m of it);
      // a neighbourhood stance serves the body where it stands — within reach, clear line.
      const serve = async (sx: number, sz: number): Promise<boolean> => {
        const face = await s.body.act({ type: "face", headingDeg: 0 });
        if (stock.run !== run) return true;
        if (!face.ok) return false;
        if (Math.hypot(st.x - sx, st.z - sz) <= 0.04) { st.x = sx; st.z = sz; }
        run.startedAt = this.sim.t;
        const outcome = await s.body.act({ type: "wait", seconds: STALL_FINISH_S });
        if (stock.run !== run) return true;
        stock.run = undefined;
        this.settle(rec, { ...outcome, target: id, detail: outcome.ok ? spec.verb : outcome.detail });
        return true;
      };
      // The serve is judged against the counter SEGMENT, not the engage gate and not one
      // exact cell (the B2 fix, re-implemented on main — cf. unmerged #389's stance set):
      // the body serves when it stands in front of the counter (not behind it), within
      // STALL_SERVE_M of the segment the approach point sits on, with a clear line to the
      // nearest segment point. A wall or the counter itself on the line still refuses.
      const SEG_HALF = 1.5;
      const nearestSeg = (): [number, number] => [Math.max(x - SEG_HALF, Math.min(x + SEG_HALF, st.x)), z];
      const servable = () => {
        if (st.z > z + 0.25) return false; // behind the counter line: not a serving position
        const [sx, sz] = nearestSeg();
        return Math.hypot(st.x - sx, st.z - sz) <= STALL_SERVE_M
          && !this.sim.world.blocked([st.x, st.y, st.z], [sx, st.y, sz], 0.32);
      };
      const tryServe = async (): Promise<boolean> => {
        if (!servable()) return false;
        const [sx, sz] = nearestSeg();
        return serve(sx, sz);
      };
      // 1) Serve in place first: a crowd parked on the exact cell displaces every walk
      //    toward it, and the soak's agents typically already stand within reach of the
      //    segment — walking closer only risks the plug.
      if (await tryServe()) return;
      if (stock.run !== run) return;
      // 2) Walk at the segment ENDS first: the plug is thickest at its centre (a body
      //    displaced due south stalls at the surface, still outside serve reach) and
      //    thins toward the ends of the counter frontage — a walk at an end stalls
      //    diagonally, usually inside serve reach of the segment. Then the nearest
      //    segment point, then a retreat to the front apron (open ground) and one more
      //    approach — bodies routed around a flank get a second run at it. Precise
      //    walks fail fast when stalled, so the sequence stays bounded; a shorter
      //    second pass follows, because the body's own attempts shuffle the plug and
      //    a stance that was walled off on the first pass is often open on the next.
      const passes: [number, number][][] = [
        [[x - SEG_HALF, z], [x + SEG_HALF, z], nearestSeg(), [x, z - 2.2], nearestSeg()],
        [[x - SEG_HALF, z], [x + SEG_HALF, z], nearestSeg()],
      ];
      for (const walks of passes) {
        for (const [wx, wz] of walks) {
          await s.body.act({ type: "go_to", point: [wx, wz], precise: true });
          if (stock.run !== run) return;
          if (await tryServe()) return;
          if (stock.run !== run) return;
        }
      }
      stock.run = undefined;
      refuse("blocked: could not reach the counter stance");
    };
    void perform();
  }

  private tickStalls(): void {
    if (!this.stallStock) return;
    for (const id of STALL_IDS) {
      const stock = this.stallStock[id];
      if (!stock.run && this.sim.t >= stock.refillAt) {
        stock.portions = STALL_CONSUMABLES[id].portions;
        stock.refillAt = Infinity;
      }
      const run = stock.run;
      if (run?.startedAt === undefined || run.rec.consumed || this.sim.t < run.startedAt + STALL_MOUTH_S) continue;
      const s = this.sessions.get(run.agentId);
      if (!s) continue;
      run.rec.consumed = id;
      stock.portions--;
      if (!stock.portions) stock.refillAt = this.sim.t + STALL_CONSUMABLES[id].refillS;
      if (this.movementEnergy) {
        s.energy = Math.min(100, s.energy + 25);
        if (s.energy >= 10) s.exhausted = false;
      }
    }
  }

  private stallObservation(agentId: string, s: Session): Pick<Observation, "heldObjects" | "stallConsumables"> {
    const stocks = this.stallStock;
    if (!stocks) return {};
    const { x, y, z } = s.body.state;
    const stallConsumables = STALL_IDS.flatMap((id) => {
      const { name, verb, approach, position } = STALL_CONSUMABLES[id];
      const stock = stocks[id];
      return Math.hypot(x - approach[0], z - approach[1]) <= 16 && Math.abs(y - position[1]) < 1.2
        ? [{ id, name, verb, approach, available: appleBody(s.figure) && stock.portions > 0 && !stock.run }]
        : [];
    });
    const id = this.stallForAgent(agentId);
    if (!id) return { stallConsumables };
    const startedAt = stocks[id].run?.startedAt;
    const elapsed = startedAt === undefined ? -1 : this.sim.t - startedAt;
    const held = elapsed >= STALL_PICKUP_S && elapsed < (id === "stall-apple" ? STALL_MOUTH_S : STALL_RETURN_S);
    return { stallConsumables, heldObjects: held ? [id] : [] };
  }

  private stallFrames(): StallFrame | undefined {
    if (!this.stallStock) return;
    const frame = (id: StallConsumableId) => {
      const { run, portions } = this.stallStock![id];
      const n = run && this.sessions.get(run.agentId)?.n;
      return {
        visible: id === "stall-water" || portions > 0,
        ...(run?.startedAt !== undefined && n !== undefined ? { motion: { n, startedAt: run.startedAt } } : {}),
      };
    };
    return { "stall-apple": frame("stall-apple"), "stall-water": frame("stall-water") };
  }

  private cancelApple(s: Session): void {
    const run = this.appleRun;
    if (!run) return;
    this.appleRun = undefined;
    if (run.startedAt !== undefined) s.body.clips.clear();
    this.settle(run.rec, { ok: false, status: "rejected", target: APPLE_ID, detail: "cancelled" });
  }

  private appleAct(id: string, s: Session, rec: ActRecord, a: Extract<ScoutAction, { type: "grab" | "place" }>): void {
    const refuse = (detail: string) => this.settle(rec, { ok: false, status: "unavailable", target: a.target, detail });
    // With the feature off observe never carries movableProps, so pointing there sent agents looking for a field that
    // does not exist (a cold 7B model retried grab eight times, cold-world eval 2026-12-02).
    if (!this.appleEnabled) return refuse("no movable props in this world: there is nothing to grab or place here");
    if (a.target !== APPLE_ID) return refuse(`unknown movable prop: the one prop here is ${JSON.stringify(APPLE_ID)} (see observe.movableProps)`);
    const figure = s.figure;
    if (!appleBody(figure)) return refuse(`unsupported_grip: this apple is fitted to ${Object.keys(APPLE_GRIPS).join(", ")}`);
    if (this.appleRun) return refuse("object_busy: an apple interaction is in progress");
    if (s.body.busy || s.body.snapshot().posture !== "standing") return refuse("stand still and finish or stop your current action first");
    if (a.type === "grab" && (this.appleHolder !== null || this.cupHolder === id)) return refuse("hand_occupied: the apple is held or your hand is occupied");
    if (a.type === "grab" && this.appleStand !== APPLE_PICKUP) return refuse("unsupported_surface: this pilot grabs from the pickup stand");
    if (a.type === "place" && this.appleHolder !== id) return refuse("not_held: grab the apple first");
    if (a.type === "place" && a.surface !== APPLE_RECEIVING) return refuse("unsupported_surface: use the apple receiving stand");
    const stand = a.type === "grab" ? APPLE_PICKUP : APPLE_RECEIVING;
    const { clip } = APPLE_STANDS[stand];
    const stance = appleStance(stand, figure);
    const st = s.body.state;
    const distance = Math.hypot(st.x - stance[0], st.z - stance[1]);
    if (distance > APPLE_APPROACH || Math.abs(st.y - appleCenter(stand)[1]) > 0.45) {
      return refuse(`out_of_reach: come within ${APPLE_APPROACH} m of the stand on its floor (go_to {point:[${stance.join(",")}]}), then ask again`);
    }
    if (this.movementEnergy && s.exhausted && distance > 0.025) return refuse("exhausted: rest before approaching the stand");
    const run: NonNullable<WorldService["appleRun"]> = { id, rec, stand, transferred: false };
    this.appleRun = run;
    const duration = clipDef(clip)!.duration;
    const perform = async () => {
      // The sim walks the body in: a routed walk for the distance, then the precise last steps onto the fitted stance.
      if (distance > 1) {
        const near = await s.body.act({ type: "go_to", point: [...stance] });
        if (this.appleRun !== run) return;
        if (!near.ok) return this.finishApple(s, near);
      }
      const approach = await s.body.act({ type: "go_to", point: [...stance], precise: true });
      if (this.appleRun !== run) return;
      if (!approach.ok) return this.finishApple(s, approach);
      const face = await s.body.act({ type: "face", headingDeg: 0 });
      if (this.appleRun !== run) return;
      if (!face.ok) return this.finishApple(s, face);
      if (Math.hypot(st.x - stance[0], st.z - stance[1]) > 0.04) {
        return this.finishApple(s, { ok: false, status: "blocked", detail: "could not reach the fitted stance" });
      }
      // Complete the last centimetres of the authored stance only after the walk
      // and turn settle and the short capsule sweep is clear.
      if (this.sim.world.blocked([st.x, st.y, st.z], [stance[0], st.y, stance[1]], 0.32)) {
        return this.finishApple(s, { ok: false, status: "blocked", detail: "the fitted stance is obstructed" });
      }
      st.x = stance[0]; st.z = stance[1]; st.heading = st.body = 0;
      run.startedAt = this.sim.t;
      s.body.clips.fire(clip);
      const outcome = await s.body.act({ type: "wait", seconds: duration });
      if (this.appleRun === run) this.finishApple(s, outcome);
    };
    void perform();
  }

  private finishApple(s: Session, outcome: ScoutOutcome): void {
    const run = this.appleRun;
    if (!run) return;
    this.appleRun = undefined;
    s.body.clips.clear();
    this.settle(run.rec, { ...outcome, target: APPLE_ID });
  }

  private appleObservation(id: string, s: Session): Pick<Observation, "movableProps" | "heldObjects"> {
    if (!this.appleEnabled) return {};
    const { x, z } = s.body.state;
    const surfaces = ([APPLE_PICKUP, APPLE_RECEIVING] as const).flatMap((stand) => {
      const { name, verb } = APPLE_STANDS[stand];
      const stance = appleBody(s.figure) ? appleStance(stand, s.figure) : APPLE_STANDS[stand].stance;
      const distance = Math.hypot(x - stance[0], z - stance[1]);
      return distance > 12 ? [] : [{ id: stand, name, approach: stance, distance: round(distance, 2), action: verb }];
    });
    const yours = this.appleHolder === id;
    const heldObjects = yours ? [APPLE_ID] : [];
    if (!yours && !surfaces.some((surface) => surface.id === this.appleStand)) return { heldObjects };
    const state = yours ? "yours" : this.appleHolder ? "held" : this.appleRun ? "reserved" : "stand";
    const actions = !appleBody(s.figure) || this.appleRun ? []
      : yours ? ["place" as const] : state === "stand" && this.appleStand === APPLE_PICKUP ? ["grab" as const] : [];
    return { heldObjects, movableProps: { object: { id: APPLE_ID, name: "Apple", state, actions }, surfaces } };
  }

  private atCupTable(s: Session): boolean {
    const { x, y, z } = s.body.state;
    return roomAt(this.sim.rooms, x, z)?.id === "tea" &&
      Math.abs(y - TEA_CUP.floorY) < 0.35 &&
      Math.hypot(x - TEA_CUP.position[0], z - TEA_CUP.position[2]) <= TEA_CUP.reach;
  }

  private cupAct(agentId: string, s: Session, rec: ActRecord, verb: CupAction): void {
    const refuse = (detail: string) => this.settle(rec, { ok: false, status: "rejected", detail });
    if (s.body.busy) return refuse("finish or stop your current action first");
    if (s.body.snapshot().posture !== "standing") return refuse("stand first to use the cup");
    if (verb === "take") {
      if (this.appleHolder === agentId) return refuse("place the apple before taking the cup");
      if (!this.atCupTable(s)) return refuse("move within reach of the Tea House lounge table");
      if (this.cupHolder !== null) return refuse("the cup is already held");
      this.cupHolder = agentId;
    } else {
      if (this.cupHolder !== agentId) return refuse("take the cup first");
      if (verb === "drink") {
        void s.body.act({ type: "play", clip: "Drinking" }).then((outcome) => {
          this.settle(rec, { ...outcome, target: TEA_CUP.id });
        });
        return;
      }
      if (!this.atCupTable(s)) return refuse("return to the Tea House lounge table to put down the cup");
      this.cupHolder = null;
    }
    this.settle(rec, { ok: true, status: "done", target: TEA_CUP.id, detail: verb });
  }

  private settle(rec: ActRecord, outcome: ScoutOutcome): void {
    rec.state = "settled";
    rec.settledAt = this.sim.t;
    rec.outcome = outcome;
  }

  /** enter_vehicle / exit_vehicle / drive. Getting in is always the agent's own explicit act: a car never takes anyone. */
  private vehicleAct(agentId: string, s: Session, rec: ActRecord): void {
    const a = rec.action as unknown as { type: string; vehicle?: string; gas?: number; brake?: number; steer?: number; heading?: number; speed?: number; reverse?: boolean; seconds?: number };
    const st = s.body.state;
    const car = this.fleet.byDriver(agentId);
    if (a.type === "enter_vehicle") {
      if (this.appleHolder === agentId) return this.settle(rec, { ok: false, status: "rejected", detail: "place the apple before driving" });
      if (this.cupHolder === agentId) return this.settle(rec, { ok: false, status: "rejected", detail: "put the Tea House cup down before driving" });
      if (car) return this.settle(rec, { ok: false, status: "rejected", detail: `you are already in ${car.id}` });
      const target = a.vehicle !== undefined ? this.fleet.byId(a.vehicle) : this.fleet.nearest(st.x, st.z)?.car;
      if (!target) return this.settle(rec, { ok: false, status: "unavailable", detail: `no such car; cars you can see are in observe.scene (kind vehicle): ${this.fleet.vehicles.map((c) => c.id).join(", ")}` });
      const d = Math.hypot(target.v.x - st.x, target.v.z - st.z);
      if (d > ENTER_RANGE_M) return this.settle(rec, { ok: false, status: "unavailable", detail: `${target.id} is ${d.toFixed(1)} m away; walk to within ${ENTER_RANGE_M} m of it first (go_to {point:[x,z]} from observe.scene), then enter_vehicle` });
      if (target.driver !== null) return this.settle(rec, { ok: false, status: "unavailable", detail: `${target.id} already has a driver` });
      if (s.body.busy || s.body.snapshot().posture !== "standing") return this.settle(rec, { ok: false, status: "rejected", detail: "finish or stop what you are doing, and stand up, before getting in" });
      target.driver = agentId;
      target.input = { gas: 0, brake: 0, steer: 0 };
      target.inputUntil = 0;
      target.tally = { red_light: 0, speeding: 0, wrong_lane: 0, collision: 0 };
      this.drives.set(agentId, { rec: null, endsAt: 0, broke: [], recent: [], bumped: false, blockedAt: -1e9, warned: "", passed: 0, wasIn: false, warnedAhead: 0, warnedJ: "" });
      this.syncDriver(s, target);
      this.rosterRev++;
      return this.settle(rec, { ok: true, status: "done", detail: `you are in ${target.id}. drive {speed: m/s (about 6 is a good cruise), heading: compass bearing 0..360 the car steers itself to (0 north, 90 east, 180 south, 270 west), seconds: 1-${MAX_DRIVE_S}} moves you and the call returns when the step ends. To turn at a junction, drive {speed: 6, turn: "left" or "right"}: the car keeps its heading to the next junction, turns inside it onto the new street's lane, and the call returns when you are through (a red lamp ahead ends it with STOP first: wait, then send the same drive again). To change direction elsewhere, set a heading. Manual controls: gas, brake, steer (+ left), reverse:true. Obey the signals, keep right, stay under 25 mph; exit_vehicle to get out`, vehicle: { id: target.id, speed: 0, infractions: [] } });
    }
    if (!car) return this.settle(rec, { ok: false, status: "unavailable", detail: `${a.type} needs a car: you are on foot. enter_vehicle first (a car within ${ENTER_RANGE_M} m)` });
    if (a.type === "exit_vehicle") {
      if (Math.abs(car.v.speed) > 1) return this.settle(rec, { ok: false, status: "rejected", detail: `still moving at ${car.v.speed.toFixed(1)} m/s: brake to a stop first (drive {brake:1, seconds:3})` });
      const hd = car.v.heading, right: [number, number] = [-Math.cos(hd), Math.sin(hd)];
      const spot = ([[1, 2.4], [-1, 2.4], [1, 3.4], [-1, 3.4]] as const)
        .map(([side, m]) => [car.v.x + right[0] * side * m, car.v.z + right[1] * side * m] as const)
        .find(([x, z]) => !this.sim.world.blocked([car.v.x, VEHICLE_Y, car.v.z], [x, VEHICLE_Y, z], 0.4));
      if (!spot) return this.settle(rec, { ok: false, status: "blocked", detail: "no room to open the door here; drive somewhere clearer" });
      this.endDrive(agentId, "you got out");
      const b = s.body.state;
      b.x = spot[0]; b.z = spot[1]; b.y = VEHICLE_Y; b.vx = b.vz = b.speed = 0;
      car.driver = null; car.v.speed = 0; car.v.steer = 0;
      this.rosterRev++;
      return this.settle(rec, { ok: true, status: "done", detail: `you are on foot beside ${car.id}`, vehicle: { id: car.id, speed: 0, infractions: [] } });
    }
    const turn = (a as { turn?: "left" | "right" }).turn, refusal = turn ? turnRefusal(car.v, turn) : null;
    if (refusal) return this.settle(rec, { ok: false, status: "rejected", detail: refusal });
    const to = (a as { to?: [number, number] }).to;
    if (to) {
      // The harness does the bearing arithmetic: weak models read "smaller z" as south and steered a U-turn into the city edge (2026-11-23 run).
      const dx = to[0] - car.v.x, dz = to[1] - car.v.z, dist = Math.hypot(dx, dz);
      if (dist <= ARRIVE_M) return this.settle(rec, { ok: true, status: "done", detail: `already at the target (${dist.toFixed(1)} m away): stop with drive {speed:0}`, vehicle: { id: car.id, speed: Math.round(car.v.speed * 10) / 10, infractions: [] } });
      const want = Math.atan2(dx, dz), gap = Math.abs(Math.atan2(Math.sin(want - car.v.heading), Math.cos(want - car.v.heading)));
      const compass = Math.round(((180 - want * 180 / Math.PI) % 360 + 360) % 360);
      if (gap > 100 * Math.PI / 180) return this.settle(rec, { ok: false, status: "rejected", detail: `the target is ${Math.round(dist)} m away BEHIND you (bearing ${compass}, you face ${Math.round(((180 - car.v.heading * 180 / Math.PI) % 360 + 360) % 360)}): a U-turn from here swings wide into the kerb. Back toward it with drive {reverse:true, seconds:5}, or drive on and turn at the next junction (turn: "left"|"right")` });
      this.startDrive(agentId, car, rec, { ...a, heading: compass, speed: a.speed ?? 6, to: [to[0], to[1]] });
      return;
    }
    this.startDrive(agentId, car, rec, a);
  }

  /** A new drive replaces the open one: the controls are simply the latest ones, held for `seconds`. */
  private startDrive(agentId: string, car: Vehicle, rec: ActRecord, c: { gas?: number; brake?: number; steer?: number; heading?: number; speed?: number; reverse?: boolean; turn?: "left" | "right"; seconds?: number; to?: [number, number] }): void {
    const run = this.drives.get(agentId) ?? { rec: null, endsAt: 0, broke: [], recent: [], bumped: false, blockedAt: -1e9, warned: "", passed: 0, wasIn: false, warnedAhead: 0, warnedJ: "" };
    if (run.rec) this.finishDrive(run, car, "replaced by a newer drive");
    run.to = c.to;
    // steer + speed with no heading is open loop: the steer is held for the whole step, the car swings off its lane and the speed hold never straightens it
    // (a weak agent sent both and never recovered). The harness drops the steer, holds the street, and says so in the result.
    run.steerDropped = c.steer !== undefined && c.speed !== undefined && c.heading === undefined && !c.reverse && !c.turn;
    if (run.steerDropped) c = { ...c, steer: undefined };
    car.input = { gas: c.gas ?? 0, brake: c.brake ?? 0, steer: c.steer ?? 0, reverse: c.reverse === true, holdSpeed: c.speed, holdHeading: c.heading === undefined ? undefined : (180 - c.heading) * Math.PI / 180 };
    // An explicit heading within 20 deg of the street axis the car is already driving along IS that axis: a cold agent that says "east" with 108 (not 90)
    // steered 18 deg off the lane and into the kerb 15 m on. A heading further off, or given by a car not on a street axis, stays as asked.
    if (c.heading !== undefined && car.input.holdHeading !== undefined) {
      const q = Math.PI / 2, ask = car.input.holdHeading, axis = Math.round(ask / q) * q;
      const gap = (a: number, b: number) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));
      if (gap(ask, axis) < 0.35 && gap(car.v.heading, axis) < 0.6) car.input.holdHeading = axis;
    }
    // A speed with no heading and no steer means "go straight on": hold the street axis the car is within 35 deg of, so the lane pursuit pulls it
    // back onto its lane. Without it the car kept the heading a turn ended on (16 deg off) and drifted across the street into the kerb.
    if (c.heading === undefined && c.speed !== undefined && c.steer === undefined && !c.reverse && !c.turn) {
      const h = car.v.heading, axis = Math.round(h / (Math.PI / 2)) * (Math.PI / 2);
      car.input.holdHeading = Math.abs(h - axis) < 0.6 ? axis : h;
    }
    const base = Math.round(car.v.heading / (Math.PI / 2)) * (Math.PI / 2);
    car.turn = c.turn ? { dir: c.turn, base, target: base + (c.turn === "left" ? 1 : -1) * Math.PI / 2, phase: "approach", t0: 0, wp: [] } : null;
    if (car.turn && c.speed === undefined && c.gas === undefined) car.input.holdSpeed = 5;
    // the models leave seconds out half the time and a 1 s step is a wasted call: a hold mode runs a full step, and ends early on its own events
    car.inputUntil = this.sim.t + (c.seconds ?? (c.turn || c.speed !== undefined || c.heading !== undefined ? MAX_DRIVE_S : 1));
    run.rec = rec; run.endsAt = car.inputUntil; run.broke = []; run.bumped = false;
    this.drives.set(agentId, run);
  }

  private finishDrive(run: DriveRun, car: Vehicle, note: string): void {
    if (!run.rec) return;
    const broke = run.broke.map((i) => `${i.kind}: ${i.detail}`);
    // The step's result carries where the car ended up, so a driver need not read observe to know how the step went.
    const end = car.driver ? this.vehicleView(car.driver) : null;
    const where = end ? `; heading ${end.compassDeg} deg (${end.facing})${end.laneErrorM === null ? "" : `, ${end.laneErrorM > 0 ? "wrong side by" : "in lane, margin"} ${Math.abs(end.laneErrorM)} m`}${end ? `, junctions passed so far ${end.junctionsPassed}` : ""}${end?.atJunction ? `; INSIDE a junction, to go straight use heading ${Math.round(end.compassDeg / 90) % 4 * 90}, to turn left ${(Math.round(end.compassDeg / 90) + 3) % 4 * 90}, right ${(Math.round(end.compassDeg / 90) + 1) % 4 * 90}` : ""}${end.signal ? `, next signal ${end.signal.lamp} in ${Math.round(end.signal.distance)} m, it changes in ${Math.round(end.signal.changesIn)} s${end.signal.lamp === "green" ? "" : ": do not enter until it is green"}. That is junction ${end.junctionsPassed + 1}: to turn there send drive {speed: 6, turn: "left" or "right"} before you reach it, a heading drive goes straight on` : ""}` : "";
    this.settle(run.rec, {
      ok: true, status: "done",
      detail: `${run.to ? `target ${Math.round(Math.hypot(run.to[0] - car.v.x, run.to[1] - car.v.z))} m away; ` : ""}${run.steerDropped ? "steer ignored when sent with speed (the car holds its street): to turn send drive {speed, turn: \"left\" or \"right\"}, to change street send a heading. " : ""}${note}; now ${car.v.speed.toFixed(1)} m/s${where}${run.bumped ? ". BLOCKED: something solid is in your way (a kerb, post, wall or body); reverse away (drive {gas:1, reverse:true}) or steer around it" : ""}${broke.length ? `. YOU BROKE THE RULES: ${broke.join("; ")}` : ""}`,
      vehicle: { id: car.id, speed: Math.round(car.v.speed * 10) / 10, infractions: [...run.broke] },
    });
    run.rec = null;
  }

  private endDrive(agentId: string, note: string): void {
    const run = this.drives.get(agentId), car = this.fleet.byDriver(agentId);
    if (run && car) this.finishDrive(run, car, note);
    this.drives.delete(agentId);
  }

  /** The driver's body rides in the car: same place, same heading, standing still, not drawn (frames() leaves it out). */
  private syncDriver(s: Session, car: Vehicle): void {
    const b = s.body.state;
    b.x = car.v.x; b.y = car.v.y; b.z = car.v.z; b.body = b.heading = car.v.heading; b.vx = b.vz = b.speed = 0;
  }

  private vehicleView(agentId: string): VehicleView | null {
    const car = this.fleet.byDriver(agentId);
    if (!car) return null;
    const { signal, laneErrorM, junction } = Fleet.senses(car, this.nowS());
    const h = car.v.heading, deg = ((h * 180 / Math.PI) % 360 + 360) % 360;   // 0 south, 90 east, 180 north, 270 west
    const facing = (["south", "east", "north", "west"] as const)[Math.round(deg / 90) % 4];
    const run = this.drives.get(agentId);
    return {
      id: car.id, speedMps: round(car.v.speed, 1), heading: round(h, 3), compassDeg: Math.round((180 - deg + 360) % 360), facing, steer: round(car.v.steer, 2),
      blocked: !!run && this.sim.t - run.blockedAt < 1.5,
      signal: signal ? { ...signal, yourAxis: true } : null,
      laneErrorM: laneErrorM === null ? null : round(laneErrorM, 1),
      atJunction: junction, junctionsPassed: run?.passed ?? 0, infractions: { ...car.tally }, recent: run?.recent.slice(-5) ?? [],
    };
  }

  private remember(s: Session, id: string, rec: ActRecord): void {
    s.records.set(id, rec);
    s.last = rec;
    while (s.records.size > this.keepRecords) {
      const oldest = s.records.keys().next().value as string;
      if (s.records.get(oldest)?.state === "running") break;
      s.records.delete(oldest);
    }
  }

  /** True when `otherId` addressed the speaker (session `s`) within REPLY_WINDOW_S: an unaddressed line now is the reply. */
  private addressedMeRecently(s: Session, otherId: string): boolean {
    const from = this.handleFor(s, otherId);
    return s.heard.some((m) => m.toYou && !m.reply && m.from === from && this.sim.t - m.t <= REPLY_WINDOW_S);
  }

  /** Speech is instant: it settles at once. Everyone within earshot with a clear line gets it; `to` makes it addressed, not private. */
  private say(agentId: string, s: Session, rec: ActRecord, name: string | undefined): void {
    const a = rec.action as unknown as { text: string; to?: string };
    rec.state = "settled";
    rec.settledAt = this.sim.t;
    let addressee: string | null = null;
    // "all"/"everyone" is a plain request to speak to whoever is near, which is what leaving to out does; handles are
    // always b-xxxxxxxx, so these words can never name a body (two capable models sent to:"all" and lost the line).
    const to = a.to !== undefined && /^(all|everyone|everybody|\*)$/i.test(a.to.trim()) ? undefined : a.to;
    if (to !== undefined) {
      addressee = this.sim.visibleBodies(agentId, undefined, ANY_FACING_DEG).find((v) => this.handleFor(s, v.id) === to)?.id ?? null;
      if (addressee === null) {
        rec.outcome = { ok: false, status: "unavailable", detail: "not_visible: no such body in sight to speak to. Handles come from observe.scene (kind body); to is optional, say without it to speak to whoever is near" };
        return;
      }
    }
    const seq = this.sayN++, text = a.text.trim(), t = round(this.sim.t, 2);
    let heardBy = 0, addresseeHeard = false;
    for (const h of this.sim.hearers(agentId, SAY_RANGE_M)) {
      const l = this.sessions.get(h.id);
      if (!l) continue;
      const reply = h.id !== addressee && addressee === null && to === undefined && this.addressedMeRecently(s, h.id);
      l.heard.push({ seq, t, from: this.handleFor(l, agentId), name: name ?? "someone", text, toYou: h.id === addressee || reply, ...(reply && { reply: true as const }), untrusted: true });
      while (l.heard.length > HEARD_KEEP) l.heard.shift();
      heardBy++;
      if (h.id === addressee) {
        addresseeHeard = true;
        this.addressedSpeech.set(rec, { id: h.id, session: l });
      }
    }
    rec.heardBy = heardBy;
    this.says.push({ seq, n: s.n, text, t });
    this.says = this.says.filter((e) => this.sim.t - e.t <= SAY_STREAM_TTL_S).slice(-20);
    // Talk with the whole body while nothing else is moving it (a seated speaker uses the seated clip).
    if (!s.body.busy) {
      const talk = {};
      s.talking = talk;
      void s.body.act({ type: "play", clip: s.body.snapshot().posture === "seated" ? "SittingTalking" : "Talking", seconds: TALK_S }).then(() => { if (s.talking === talk) s.talking = undefined; });
    }
    rec.outcome = { ok: true, status: "done", detail: heardBy === 0 ? "nobody within earshot heard you" : addressee && !addresseeHeard ? `${heardBy} heard you; the one you addressed is out of earshot (${SAY_RANGE_M} m)` : `${heardBy} heard you` };
  }

  /** The opaque name this agent's visit gives to another body (stable within the visit, meaningless elsewhere). */
  private handleFor(s: Session, targetId: string): string {
    return "b-" + createHmac("sha256", s.salt).update(targetId).digest("hex").slice(0, 8);
  }

  /** An action naming a body by handle becomes a point action on where that body is NOW; null when it is not in sight. */
  private resolveBody(agentId: string, s: Session, action: ScoutAction): ScoutAction | null {
    if (!("body" in action) || action.body === undefined) return action;
    const car = this.fleet.vehicles.find((c) => c.id === action.body);
    if (car && (action.type === "go_to" || action.type === "run_to") && Math.hypot(car.v.x - s.body.state.x, car.v.z - s.body.state.z) <= SEE_VEHICLE_M) {
      // a car is not a body: walk to a spot beside it, inside enter range, on the near side
      const me = s.body.state, d = Math.max(Math.hypot(car.v.x - me.x, car.v.z - me.z), 1e-6), stand = Math.max(0, d - 2) / d;
      // approach: this point is computed, not chosen — destination dispersion must land here exactly.
      return { type: action.type, point: [round(me.x + (car.v.x - me.x) * stand, 2), round(me.z + (car.v.z - me.z) * stand, 2)], approach: true };
    }
    const seen = this.sim.visibleBodies(agentId, undefined, ANY_FACING_DEG).find((v) => this.handleFor(s, v.id) === action.body);
    if (!seen) return null;
    const me = s.body.state, t = seen.body.state;
    if (action.type === "face") return { type: "face", point: [t.x, t.z] };
    if (action.type !== "go_to" && action.type !== "run_to") return null;
    // stop 1.2 m short of them, on the near side
    const d = Math.max(seen.distance, 1e-6), stand = Math.max(0, d - 1.2) / d;
    // approach: this point is computed, not chosen — destination dispersion must land here exactly.
    return { type: action.type, point: [round(me.x + (t.x - me.x) * stand, 2), round(me.z + (t.z - me.z) * stand, 2)], approach: true };
  }

  /** One glance from the body's eyes: a depth image and a class image (look.ts), with the scene read at the same instant. */
  look(agentId: string): LookView {
    const s = this.session(agentId);
    const r = this.sim.look(agentId);
    if (!r) throw new WorldError("no_body", "no body: attach one first");
    const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
    const vfov = (2 * Math.atan(Math.tan((LOOK_HFOV_DEG * Math.PI) / 360) * (r.height / r.width)) * 180) / Math.PI;
    void s;
    return {
      width: r.width, height: r.height,
      depthPng: b64(encodeGrayPng(r.width, r.height, 16, r.depthMm)),
      classPng: b64(encodeGrayPng(r.width, r.height, 8, r.classes)),
      legend: LOOK_LEGEND,
      camera: { gaze: { ...s.body.exec.gaze }, hfovDeg: LOOK_HFOV_DEG, vfovDeg: round(vfov, 1), farM: LOOK_FAR_M, noHit: LOOK_NO_HIT, note: "collision geometry, not visual: glass reads as wall; shop doors are marked as door (a 1.2 x 2.1 m rectangle in the wall); seats and props are small markers; bodies carry no handle (match them to observe.scene by bearing)" },
      observation: this.observe(agentId, 0, s.body.exec.gaze.yawDeg),
    };
  }

  /** The body's own state, without the scene (cheap "do I have a body, where am I" check). Names the figure worn. */
  body(agentId: string): AgentSnapshot & { figure: string } {
    const s = this.session(agentId);
    return { ...s.body.snapshot(), figure: s.figure };
  }

  invitationRecipient(agentId: string, actId: string): string | undefined {
    const record = this.actRecord(agentId, actId);
    if (!record || record.settledAt === undefined || this.sim.t - record.settledAt >= HEARD_TTL_S) return undefined;
    const proof = this.addressedSpeech.get(record);
    return proof && this.sessions.get(proof.id) === proof.session ? proof.id : undefined;
  }

  inStoneCabin(agentId: string): boolean {
    const { x, z } = this.body(agentId);
    return roomAt(this.sim.rooms, x, z)?.id === "house-cabin-1";
  }

  actRecord(agentId: string, id: string): ActRecord | undefined {
    return this.session(agentId).records.get(id);
  }

  observe(agentId: string, heardSince = 0, yawDeg = 0): Observation {
    const s = this.session(agentId);
    s.heard = s.heard.filter((m) => this.sim.t - m.t <= HEARD_TTL_S);
    const st = s.body.state;
    const np = nearestPlace(this.sim.places, st.x, st.z);
    const room = roomAt(this.sim.rooms, st.x, st.z);
    const eye: [number, number, number] = [st.x, st.y + 1.55, st.z];
    const interactables = this.sim.interact.list()
      .filter((i) => i.kind !== "egg" || (
        Math.abs(st.y - i.floorY) <= 1.6 &&
        !this.sim.world.sightBlocked?.(eye, [i.pos[0], i.pos[1] + .2, i.pos[2]])
      ))
      .map((i) => ({ id: i.id, label: i.label, kind: i.kind, pos: [i.pos[0], i.pos[2]] as [number, number], on: this.sim.interact.isOn(i.id) }));
    const seats: ScoutSeat[] = room
      ? this.sim.sittables
          .filter((t) => t.building === room.id)
          .map((t) => {
            const holder = this.sim.seatHolder(t.id);
            return { id: t.id, kind: t.kind, pos: t.seat, group: t.group, state: holder === null ? "free" : holder === agentId ? "yours" : "taken" };
          })
      : [];
    return {
      t: round(this.sim.t, 2),
      body: { ...s.body.snapshot(), figure: s.figure },
      ...(this.movementEnergy ? { energy: { current: round(s.energy, 2), max: 100, exhausted: s.exhausted } } : {}),
      nearestPlace: np ? { id: np.place.id, name: np.place.name, kind: np.place.kind, dist: round(np.dist, 2) } : null,
      insideRoom: room?.name ?? null,
      ...(this.cupHolder === agentId || (room?.id === "tea" && Math.abs(st.y - TEA_CUP.floorY) < 0.35) ? {
        teaCup: {
          id: TEA_CUP.id,
          position: TEA_CUP.position,
          approach: TEA_CUP.approach,
          state: this.cupHolder === agentId ? "yours" : this.cupHolder === null ? "table" : "held",
          actions: this.cupHolder === agentId ? ["drink", "put_down"] : this.cupHolder === null ? ["take"] : [],
        },
      } : {}),
      ...this.appleObservation(agentId, s),
      ...this.stallObservation(agentId, s),
      ...teaLandmarks(st, eye, this.sim.world, st.body + yawDeg * Math.PI / 180,
        this.sim.door.state, this.sim.elevator, this.sim.teaFloors),
      scene: [...oracleScene(this.sim.places, this.sim.rooms, { x: st.x, z: st.z, heading: st.body }, {}, interactables, seats), ...this.seenBodies(agentId, s), ...this.seenVehicles(agentId, st)]
        .sort((a, b) => a.distance - b.distance),
      vehicle: this.vehicleView(agentId),
      lastAct: s.last,
      heard: s.heard.filter((m) => m.seq > heardSince),
    };
  }

  /** Cars within reach of the eye as scene objects: you can read where they are from afar, but you must walk up and choose to get in. */
  private seenVehicles(agentId: string, st: { x: number; z: number; body: number }): OracleObject[] {
    return this.fleet.vehicles.flatMap((c) => {
      const distance = Math.hypot(c.v.x - st.x, c.v.z - st.z);
      if (distance > SEE_VEHICLE_M) return [];
      return [{
        kind: "vehicle" as const, id: c.id, name: c.label, bearingDeg: round(bearingDeg(st.body, c.v.x - st.x, c.v.z - st.z), 1), distance: round(distance, 2),
        state: c.driver === null ? "free" : c.driver === agentId ? "yours" : "occupied",
        note: c.driver === null ? `walk to it with go_to {body:"${c.id}"}, then enter_vehicle {vehicle:"${c.id}"} once within ${ENTER_RANGE_M} m; walking past does nothing` : undefined,
      }];
    });
  }

  /** Other bodies in sight as oracle objects. No agent id, no name, no coordinates: a handle, where, and what they are doing. */
  private seenBodies(agentId: string, s: Session): OracleObject[] {
    const me = s.body.state;
    return this.sim.visibleBodies(agentId).map((v) => {
      const snap = v.body.snapshot();
      const toMe = Math.atan2(me.x - snap.x, me.z - snap.z);
      const facingYou = Math.abs(Math.atan2(Math.sin(toMe - snap.heading), Math.cos(toMe - snap.heading))) <= Math.PI / 4;
      return {
        kind: "body" as const, id: this.handleFor(s, v.id), name: "someone", bearingDeg: round(v.bearingDeg, 1), distance: round(v.distance, 2),
        posture: snap.posture, doing: snap.clip, facingYou, moving: snap.speed > 0.3,
        note: "use with face {body} or go_to {body}",
      };
    });
  }

  /** Every body's pose this instant, quantised for the viewer stream. Not agent-scoped: it is the public picture of the world. */
  frames(): { epoch: string; t: number; rosterRev: number; b: PoseTuple[]; say: SayEvent[]; teaCupHolder: number | null; apple?: AppleFrame; stallProps?: StallFrame } {
    const b: PoseTuple[] = [];
    for (const [id, s] of this.sessions) if (!this.fleet.byDriver(id)) b.push(encodePose(s.n, s.body.pose()));   // a driver is the car
    b.push(...this.fleet.poses());
    if (this.ambient) b.push(...this.ambient.poses());
    const say = this.says.filter((e) => this.sim.t - e.t <= SAY_STREAM_TTL_S).map((e) => ({ ...e, text: e.text.slice(0, 140) }));
    const run = this.appleRun;
    const n = run && this.sessions.get(run.id)?.n;
    const apple: AppleFrame | undefined = this.appleEnabled ? {
      stand: this.appleStand,
      holder: this.appleHolder === null ? null : this.sessions.get(this.appleHolder)?.n ?? null,
      motion: run?.startedAt !== undefined && n !== undefined ? { n, stand: run.stand, startedAt: run.startedAt } : null,
    } : undefined;
    return { epoch: this.epoch, t: round(this.sim.t, 3), rosterRev: this.rosterRev, b, say, apple, stallProps: this.stallFrames(), teaCupHolder: this.cupHolder ? this.sessions.get(this.cupHolder)?.n ?? null : null };
  }

  /** Body number -> agent id (gateway-side only: it turns this into a display name) and the body model to draw. */
  roster(): { epoch: string; rev: number; bodies: { n: number; agentId: string; body: string }[] } {
    return { epoch: this.epoch, rev: this.rosterRev, bodies: [...[...this.sessions].map(([agentId, s]) => ({ n: s.n, agentId, body: s.figure })), ...this.fleet.roster(), ...(this.ambient?.roster() ?? [])] };
  }

  /** The named places an agent may `go_to`: ids and names only (positions are perceived through `observe`).
   *  A shopfront's interior `room` id rides along (null when the place has none): it is the
   *  alternate `go_to` address for the same door, enumerable here so a cold agent can
   *  discover room targets from the API instead of only from observe's near-range doors. */
  places(): { id: string; name: string; kind: string; room: string | null; features?: string[] }[] {
    // Stalls are the Bazaar: tag them so a search for "bazaar" or "market" finds it (a visitor's search found 0, prod 2026-12-04).
    return this.sim.places.map((p) => ({
      id: p.id, name: p.name, kind: p.kind, room: p.room ?? null,
      ...(p.room === "tea" && this.sim.elevator.ready
        ? { features: ["elevator", "second floor", "restrooms"] }
        : p.kind === "stall" ? { features: ["bazaar", "market"] } : {}),
    }));
  }

  /** The clips `play` accepts: name, whether it loops (held for `seconds`), and its own length in seconds. */
  clips(): { name: string; loop: boolean; seconds: number; seatedOk: boolean; seatedOnly?: boolean; aliases: string[] }[] {
    return SOCIAL_CLIPS.map((name) => {
      const d = clipDef(name);
      return { name, loop: d?.loop ?? false, seconds: round(d?.duration ?? 0, 2), seatedOk: !!d?.seatedOk, ...(d?.seatedOnly ? { seatedOnly: true } : {}), aliases: d?.aliases ?? [] };
    // Seated-only clips last: SittingTalking used to head the list, and cold models played the first entry while
    // standing, got "requires sitting" and spiralled into sit attempts (cold-world eval, 2026-12-02). Stable sort.
    }).sort((a, b) => Number(!!a.seatedOnly) - Number(!!b.seatedOnly));
  }

  /** Step the driven cars (in substeps like the bodies), carry each driver's body along, and settle drive commands whose time is up. */
  private driveCars(dt: number): void {
    if (!this.fleet.vehicles.some((c) => c.driver !== null)) return;
    const now = this.nowS();
    for (let left = dt; left > 1e-9; left -= SUBSTEP_S) {
      const h = Math.min(left, SUBSTEP_S);
      for (const { car, infractions, blocked } of this.fleet.step(h, this.sim.t, now, (c) => this.sim.vehicleWorld([...Fleet.discIds(c), c.driver!], 1.5))) {
        const run = this.drives.get(car.driver!);
        if (!run) continue;
        if (blocked) { run.bumped = true; run.blockedAt = this.sim.t; }
        for (const i of infractions) { run.broke.push(i); run.recent.push(`${i.kind}: ${i.detail}`); }
        run.recent = run.recent.slice(-10);
      }
    }
    for (const c of this.fleet.vehicles) {
      if (c.driver === null) continue;
      const s = this.sessions.get(c.driver), run = this.drives.get(c.driver);
      if (s) this.syncDriver(s, c);
      let entered = false;
      if (run) {
        const inside = Fleet.senses(c, now).junction;
        if (inside && !run.wasIn) { run.passed++; entered = true; }
        run.wasIn = inside;
      }
      if (run?.rec && c.turn?.phase === "inside" && run.endsAt < this.sim.t + 4) { run.endsAt = c.inputUntil = this.sim.t + 4; }   // never time out half way round
      if (run?.rec && c.turn?.phase === "done") {
        const dir = c.turn.dir, deg = Math.round(((180 - c.turn.target * 180 / Math.PI) % 360 + 360) % 360);
        c.turn = null;
        c.inputUntil = Math.min(c.inputUntil, this.sim.t + 1);
        this.finishDrive(run, c, `TURNED ${dir} at junction ${run.passed}: now heading ${deg}`);
        continue;
      }
      if (entered && !c.turn && run?.rec && c.v.speed > 1 && this.sim.t < run.endsAt) {
        // Entering a junction ends the step so the agent can turn there: a 5 s step at 6 m/s would cross a 10 m junction without the chance.
        c.inputUntil = Math.min(c.inputUntil, this.sim.t + 1.5);   // the car carries on a moment, then brakes inside the junction
        this.finishDrive(run, c, `JUNCTION ${run.passed}: you are inside it, send the next drive now`);
        continue;
      }
      if (run?.rec && run.to && !c.turn) {
        const dist = Math.hypot(run.to[0] - c.v.x, run.to[1] - c.v.z);
        if (dist <= Math.max(ARRIVE_M, c.v.speed * c.v.speed / 9 + 1)) {   // the car brakes at about 5.4 m/s2
          c.input.holdSpeed = 0; c.input.holdHeading = c.v.heading; c.inputUntil = this.sim.t + 4;
          this.finishDrive(run, c, `ARRIVED: the target is ${dist.toFixed(1)} m away, the car is braking to a halt on it`);
          run.to = undefined;
          continue;
        }
      }
      if (run?.rec && this.sim.t >= run.endsAt) this.finishDrive(run, c, "done");
      else if (run?.rec && run.bumped) { c.inputUntil = this.sim.t; this.finishDrive(run, c, "stopped"); }
      else if (run?.rec && c.v.speed > 1 && c.turn?.phase !== "inside" && this.obstacleAhead(c, run)) { /* the step ended inside obstacleAhead */ }
      else if (run?.rec && !c.turn && endOfRoadAhead(c.v) !== null) {
        // The streets end at +-135 m and there is nothing beyond: brake to a halt every time (not once), so pressing on cannot creep to the edge.
        const m = Math.round(endOfRoadAhead(c.v)!);
        c.inputUntil = this.sim.t;
        this.finishDrive(run, c, `END OF ROAD ahead: the city ends about ${m} m ahead, the car is braking to a halt on its own and stopped before the edge. ${endOfRoadAdvice(c.v)}`);
      }
      else if (run?.rec && c.v.speed > 1) {
        // A step also ends the moment a signal that is not green is close enough that stopping takes thought: the car brakes to a halt, the agent decides.
        const { signal } = Fleet.senses(c, now);
        const key = signal ? `${signal.lamp}@${Math.round((c.v.x + Math.sin(c.v.heading) * signal.distance) / 10)},${Math.round((c.v.z + Math.cos(c.v.heading) * signal.distance) / 10)}` : "";
        const jkey = signal ? `${Math.round((c.v.x + Math.sin(c.v.heading) * signal.distance) / 10)},${Math.round((c.v.z + Math.cos(c.v.heading) * signal.distance) / 10)}` : "";
        if (signal && signal.lamp === "green" && !c.turn && signal.distance <= JUNCTION_WARN_M && run.warnedJ !== jkey) {
          // A junction is the one place a heading drive is not enough: the model needs seconds to choose, so the car halts well short of it.
          run.warnedJ = jkey;
          c.inputUntil = this.sim.t;
          this.finishDrive(run, c, `JUNCTION AHEAD: junction ${run.passed + 1} is ${Math.round(signal.distance)} m ahead, the signal is green. To turn there send drive {speed: 5, turn: "left" or "right"}; to go straight on send a heading drive. The car is braking to a halt on its own, so you have time to choose`);
        }
        if (!signal || signal.lamp === "green") run.warned = "";
        else if (signal.distance <= Math.max(14, c.v.speed * c.v.speed / 3.5 + 6) && run.warned !== key) {
          run.warned = key; run.warnedJ = jkey;
          c.inputUntil = this.sim.t;
          this.finishDrive(run, c, `STOP: the signal ahead is ${signal.lamp}, ${Math.round(signal.distance)} m away at ${c.v.speed.toFixed(1)} m/s. Brake to a halt before the junction (drive {speed:0}); wait with drive {speed:0, seconds:5} until it is green (its lamp and "changes in" are in observe.vehicle.signal), then go; the car is braking to a halt on its own`);
        }
      }
    }
  }

  /**
   * Something solid on the line ahead within stopping range ends the step like a near red signal does: the car brakes to a halt and the agent decides.
   * Once per obstacle (by distance bucket) so a driver who chooses to creep on is not cut short every call.
   */
  private obstacleAhead(c: Vehicle, run: DriveRun): boolean {
    const h = c.v.heading, sx = Math.sin(h), sz = Math.cos(h), range = Math.max(9, c.v.speed * c.v.speed / 3 + 5);
    const world = this.sim.vehicleWorld([...Fleet.discIds(c), c.driver!], 1.5);
    const fx = c.v.x + sx * DISC_OFFSET, fz = c.v.z + sz * DISC_OFFSET;
    for (const d of [4, 7, 11, 16, 22, 30]) {
      if (d > range) break;
      if (!world.blocked([fx, VEHICLE_Y, fz], [fx + sx * d, VEHICLE_Y, fz + sz * d], DISC_R)) continue;
      if (run.warnedAhead === d) return false;
      run.warnedAhead = d;
      c.inputUntil = this.sim.t;
      this.finishDrive(run, c, `STOP: something solid is about ${d} m ahead at ${c.v.speed.toFixed(1)} m/s. Brake (drive {speed:0}) and steer or reverse clear before you go on; the car is braking to a halt on its own`);
      return true;
    }
    run.warnedAhead = 0;
    return false;
  }

  /** Advance the world by `dt` simulation seconds and stop bodies whose agent went quiet. */
  tick(dt: number): void {
    const before = this.movementEnergy ? [...this.sessions].map(([id, s]) => ({
      id, s, x: s.body.state.x, z: s.body.state.z, driving: this.fleet.byDriver(id),
      running: s.body.snapshot().clip === "Run" || s.last?.action.type === "run_to" && s.last.state === "running",
    })) : [];
    this.sim.tick(dt);
    this.tickStalls();
    const run = this.appleRun;
    if (run?.startedAt !== undefined && !run.transferred && this.sim.t >= run.startedAt + APPLE_STANDS[run.stand].contact) {
      run.transferred = true;
      this.appleHolder = run.stand === APPLE_PICKUP ? run.id : null;
      this.appleStand = run.stand;
    }
    this.driveCars(dt);
    for (const { id, s, x, z, driving, running } of before) {
      const distance = Math.hypot(s.body.state.x - x, s.body.state.z - z);
      if (distance > 0.0001) {
        s.cabinRestUntil = undefined;
        s.energy = Math.max(0, s.energy - distance * (driving ? 0.18 : running ? 0.32 : 0.09));
        if (s.energy === 0) {
          const newlyExhausted = !s.exhausted;
          s.exhausted = true;
          if (driving) {
            driving.turn = null;
            driving.inputUntil = this.sim.t;
            const run = this.drives.get(id);
            if (run?.rec) this.finishDrive(run, driving, "exhausted: rest to recover");
          } else if (newlyExhausted && s.body.busy) {
            void s.body.act({ type: "stop" });
          }
        }
      } else if (!driving && (!s.body.busy || s.body.snapshot().posture === "seated")) {
        const baseRate = s.body.snapshot().posture === "seated" ? 3 : 1;
        const boostedTime = Math.min(dt, Math.max(0, (s.cabinRestUntil ?? 0) - (this.sim.t - dt)));
        s.energy = Math.min(100, s.energy + (dt + boostedTime) * baseRate);
        if (s.energy >= 10) s.exhausted = false;
      }
    }
    for (const d of this.fleet.discs()) this.sim.publishDisc(d.id, d.x, VEHICLE_Y, d.z, d.r, d.h, d.vx, d.vz);
    if (this.ambient) {
      this.ambient.step(dt, [...this.sessions.values()].map((x) => x.body.state), this.fleet.parkedDiscs());
      for (const d of this.ambient.discs()) this.sim.publishDisc(d.id, d.x, NPC_GROUND_Y, d.z, d.r, d.h, d.vx, d.vz);
    }
    for (const [id, s] of this.sessions) {
      if (this.sim.t - s.lastSeen > this.leaseS && s.body.busy) {
        if (this.appleRun?.id === id) this.cancelApple(s);
        this.cancelStall(id);
        void s.body.act({ type: "stop" });
        s.lastSeen = this.sim.t; // one stop per lease period, not one per tick
      }
      void id;
    }
  }
}

const round = (x: number, d: number) => Math.round(x * 10 ** d) / 10 ** d;

/** What to tell an agent whose action was refused because an earlier one is still open. */
function busyHint(running: ActRecord | undefined): string {
  const open = running ? `your ${running.action.type}${"place" in running.action && running.action.place ? ` ${running.action.place}` : ""} (id ${running.id}) is still running` : "an earlier action is still running";
  return `${open}. One action at a time: wait for it to settle (GET /world/act/<id>?waitMs=10000, repeat; a long walk takes minutes) or send {"type":"stop"} to cancel it.`;
}
