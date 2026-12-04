// verseSim.ts — the server-side world: collision, the shared door and prop controllers, and every agent's body.
//
// What GlbWorld.tsx assembles per mounted page (WalkColliders, the Tea House door machine, the InteractController) and what
// ScoutAgent's interval does per tick, with no React and no browser. Pure and IO-free: the host (packages/world-sim/node/loadWorld.ts,
// later apps/sim) fills the collision sets and the world data; this class only simulates.
import { DOOR_KEY_PREFIX, doorBox, doorKey, HouseDoor } from "./houseDoor";
import { ActorRegistry } from "./actors";
import { ArrivalReservations } from "./arrival";
import { AgentBody, SUBSTEP_S, BODY_HEIGHT_M, type AgentBodyDeps } from "./agentBody";
import { BODY_REMY } from "./bodies";
import type { CityNav } from "./cityNav";
import { boxesMesh, createCapsuleWorld } from "./capsuleWorld";
import { LOOK_CLASSES, LOOK_EYE_M, renderLook, type LookOpts, type LookResult, type LookScene } from "./look";
import { InteractController, type InteractableDef } from "./interactables";
import { bearingDeg, type ScoutPlace, type ScoutRoomShape, type Sittable } from "./scout";
import { TEA_BLOCKER_BOX, TeaDoorController, type TeaDoorChannel } from "./teaDoor";
import { TeaElevatorController } from "./teaElevator";
import type { TeaFloorPlan } from "./teaLandmarks";
import { teaLiftCollision } from "./teaLiftCollision";
import { WalkColliders } from "./walkColliders";
import { WALK_CONFIG, type Hit, type Vec3, type World } from "./walker";
const VEHICLE_HALF_WIDTH = 0.8;   // m, lateral probe offset (a car is about 1.9 m wide)

/** The default door channel: nobody in particular (each body passes its own through `door.drive`). */
const NO_CHANNEL: TeaDoorChannel = { fireDoor: () => false, doorPlaying: false };

export interface VerseData {
  places: ScoutPlace[];
  sittables: Sittable[];
  /** Room footprints and doors, for the scene a body senses (`oracleScene`). */
  rooms?: ScoutRoomShape[];
  teaFloors?: readonly TeaFloorPlan[];
}

export type AddBodyOpts = Pick<AgentBodyDeps, "spawn"> & { id: string; hipsY?: number };

/** Eye height above the feet, m (sight lines run eye to eye). */
const EYE_M = LOOK_EYE_M;
/** How far observe lists other bodies. Was 15 m: visitors could not find residents a stall row away and decoded world_look images
 *  to spot them out to 40 m (prod, 2026-12-04). */
export const SIGHT_RANGE_M = 25;

export class VerseSim {
  /** The walker's collision sets (resident Bazaar, districts, interior furniture boxes, the door blocker). */
  readonly walk = new WalkColliders();
  readonly door: TeaDoorController;
  readonly interact = new InteractController();
  readonly elevator = new TeaElevatorController();
  /** House front doors by room id (rooms with a `doorLeaf` spec). */
  readonly houseDoors = new Map<string, HouseDoor>();
  private liftCollision?: ReturnType<typeof teaLiftCollision>;
  /** Simulation clock, s (advances by whole substeps). */
  t = 0;
  /** Optional baked navmesh handed to every new body as its route planner. */
  nav: CityNav | undefined;
  private data: VerseData = { places: [], sittables: [], rooms: [] };
  private readonly bodies = new Map<string, AgentBody>();
  private readonly staticWorld: World;
  private readonly planningWorld: World;
  /** Mover registry (shares the walk colliders' registry, TTL on the sim clock so a paused sim does not expire bodies). */
  private readonly actors: ActorRegistry;
  /** Arrival-stance reservations (arrival.ts): one per world, shared by every body. */
  readonly arrivals = new ArrivalReservations();

  constructor() {
    this.actors = new ActorRegistry(2000, () => this.t * 1000);
    this.door = new TeaDoorController({
      channel: NO_CHANNEL,
      selfTick: false, // ticked once per substep by tick()
      setBlocker: (on) => {
        if (on) {
          const m = boxesMesh([TEA_BLOCKER_BOX], [0, 0], "door:tea");
          if (m) this.walk.set("door:tea", [m]);
        } else {
          this.walk.drop("door:tea");
        }
      },
    });
    this.staticWorld = createCapsuleWorld(this.walk.list);
    this.planningWorld = createCapsuleWorld(() => this.walk.listWithoutPrefix(DOOR_KEY_PREFIX));
  }

  /** The static collision world (no other actors): for spawn search, probes and tests. */
  get world(): World { return this.staticWorld; }

  enableElevator(): void {
    if (this.liftCollision) return;
    this.elevator.ready = true;
    this.liftCollision = teaLiftCollision(this.elevator);
    this.liftCollision.update();
    this.walk.set("elevator:dynamic", this.liftCollision.meshes);
  }

  setData(data: VerseData, interactables: readonly InteractableDef[] = []): void {
    this.data = data;
    this.interact.register(interactables);
    for (const room of data.rooms ?? []) {
      if (!room.doorLeaf || this.houseDoors.has(room.id)) continue;
      const key = doorKey(room.id), box = doorBox(room.doorLeaf);
      this.houseDoors.set(room.id, new HouseDoor(room.doorLeaf, (blocked) => {
        if (!blocked) return this.walk.drop(key);
        const mesh = boxesMesh([box], [0, 0], key);
        if (mesh) this.walk.set(key, [mesh]);
      }));
    }
  }

  get places(): ScoutPlace[] { return this.data.places; }
  get sittables(): Sittable[] { return this.data.sittables; }
  get rooms(): ScoutRoomShape[] { return this.data.rooms ?? []; }
  get teaFloors(): readonly TeaFloorPlan[] { return this.data.teaFloors ?? []; }

  /** True once the resident collision is loaded (a body cannot find ground before that). */
  /** Resident NPCs (cars, pedestrians) are solid discs to every agent body: publish one each tick; the registry drops it after its TTL. */
  publishDisc(id: string, x: number, y: number, z: number, radius: number, height: number, vx = 0, vz = 0): void {
    this.actors.publishWalker(id, { x, y, z, vx, vz }, radius, height, true);
  }

  /** The collision world of a car: static geometry plus every actor except `skip` (its own discs and its driver). */
  vehicleWorld(skip: string[], height: number): World {
    const sw = this.staticWorld;
    const actorsOnly = this.actors.wrapWorld({ ...sw, blocked: (_f: Vec3, _t: Vec3, _r: number): Hit | null => null }, skip, height);
    // Static geometry is probed at the WALKING radius, three points across the car's width: a capsule probe wider than the walker puts its
    // lower sphere under the floor and hits the seams between road triangles (measured 2026-11-21: a diagonal "wall" across a flat street).
    return {
      ...sw,
      blocked: (from, to, radius) => {
        const dx = to[0] - from[0], dz = to[2] - from[2], len = Math.hypot(dx, dz);
        if (len > 1e-6) {
          const px = -dz / len * VEHICLE_HALF_WIDTH, pz = dx / len * VEHICLE_HALF_WIDTH;
          for (const k of [0, 1, -1]) {
            const hit = sw.blocked([from[0] + px * k, from[1], from[2] + pz * k], [to[0] + px * k, to[1], to[2] + pz * k], WALK_CONFIG.radius);
            if (hit) return hit;
          }
        }
        return actorsOnly.blocked(from, to, radius);
      },
    };
  }
  get ready(): boolean { return this.walk.status === "ready"; }

  addBody(opts: AddBodyOpts): AgentBody {
    if (!this.ready) throw new Error("collision not ready");
    if (this.bodies.has(opts.id)) throw new Error(`body ${opts.id} already exists`);
    const body = new AgentBody({
      id: opts.id,
      world: this.actors.wrapWorld({
        ...this.staticWorld,
        prepareStep: (state) => this.elevator.prepare(state),
        finishStep: (state) => this.elevator.observe(state),
      }, opts.id, BODY_HEIGHT_M),
      planningWorld: this.planningWorld,
      nav: this.nav,
      actors: this.actors,
      arrivals: this.arrivals,
      places: this.data.places,
      sittables: this.data.sittables,
      seatTaken: (seat) => this.seatTakenBy(seat, opts.id),
      rooms: this.data.rooms,
      door: this.door,
      interact: this.interact,
      elevator: this.elevator,
      hipsY: opts.hipsY ?? BODY_REMY.hipsY, // the browser scout's seated-drop body
      spawn: opts.spawn,
      clockMs: () => this.t * 1000,
    });
    this.bodies.set(opts.id, body);
    this.actors.publishWalker(opts.id, body.state, 0.4, BODY_HEIGHT_M, true);
    return body;
  }

  /** Id of the other body holding this seat, or null. */
  seatHolder(seat: string, exceptId?: string): string | null {
    for (const [id, b] of this.bodies) if (id !== exceptId && b.exec.claimedSeatId === seat) return id;
    return null;
  }

  private seatTakenBy(seat: string, selfId: string): boolean { return this.seatHolder(seat, selfId) !== null; }

  /**
   * Other bodies this one can see: within `range`, inside the view cone (always within touch range 2.5 m) and with a clear sight line
   * between eye points. Truth for the senses; callers choose what to reveal.
   */
  visibleBodies(selfId: string, range = SIGHT_RANGE_M, halfFovDeg = 65): { id: string; body: AgentBody; distance: number; bearingDeg: number }[] {
    const me = this.bodies.get(selfId);
    if (!me) return [];
    const a = me.state;
    const out: { id: string; body: AgentBody; distance: number; bearingDeg: number }[] = [];
    for (const [id, b] of this.bodies) {
      if (id === selfId) continue;
      const t = b.state;
      const distance = Math.hypot(t.x - a.x, t.z - a.z);
      if (distance > range || Math.abs(t.y - a.y) > 3) continue;
      const bearing = bearingDeg(a.body, t.x - a.x, t.z - a.z);
      if (Math.abs(bearing) > halfFovDeg && distance > 2.5) continue;
      if (this.staticWorld.sightBlocked?.([a.x, a.y + EYE_M, a.z], [t.x, t.y + EYE_M, t.z])) continue;
      out.push({ id, body: b, distance, bearingDeg: bearing });
    }
    return out.sort((x, y) => x.distance - y.distance);
  }

  /** Bodies that hear `selfId` speak: within `range` and a clear sight line (any facing: sound carries behind you). Nearest first. */
  hearers(selfId: string, range: number): { id: string; distance: number }[] {
    const me = this.bodies.get(selfId);
    if (!me) return [];
    const a = me.state, out: { id: string; distance: number }[] = [];
    for (const [id, b] of this.bodies) {
      if (id === selfId) continue;
      const t = b.state, distance = Math.hypot(t.x - a.x, t.z - a.z);
      if (distance > range || Math.abs(t.y - a.y) > 3) continue;
      if (this.staticWorld.sightBlocked?.([a.x, a.y + EYE_M, a.z], [t.x, t.y + EYE_M, t.z])) continue;
      out.push({ id, distance });
    }
    return out.sort((x, y) => x.distance - y.distance);
  }

  /** One glance from `selfId`'s eyes along its heading: depth and class images (look.ts). Null when there is no such body. */
  look(selfId: string, markerRangeM = 25, opts: LookOpts = {}): LookResult | null {
    const me = this.bodies.get(selfId);
    if (!me) return null;
    const a = me.state, near = (x: number, z: number) => Math.hypot(x - a.x, z - a.z) <= markerRangeM;
    const scene: LookScene = { spheres: [], bodies: [], doors: [] };
    for (const [id, b] of this.bodies) {
      if (id === selfId) continue;
      const t = b.state;
      if (near(t.x, t.z)) scene.bodies.push({ x: t.x, z: t.z, y0: t.y, y1: t.y + BODY_HEIGHT_M, r: 0.4 });
    }
    // Doors: every room door sits on its room's rectangle edge; model it as a 1.2 x 2.1 m rectangle in that wall plane.
    for (const r of this.rooms) {
      if (!near(r.door[0], r.door[1])) continue;
      const [x0, z0, x1, z1] = r.rect, [dx, dz] = r.door;
      const edges = [
        { axis: "x" as const, at: Math.min(x0, x1), off: Math.abs(dx - Math.min(x0, x1)), mid: dz },
        { axis: "x" as const, at: Math.max(x0, x1), off: Math.abs(dx - Math.max(x0, x1)), mid: dz },
        { axis: "z" as const, at: Math.min(z0, z1), off: Math.abs(dz - Math.min(z0, z1)), mid: dx },
        { axis: "z" as const, at: Math.max(z0, z1), off: Math.abs(dz - Math.max(z0, z1)), mid: dx },
      ];
      const e = edges.reduce((p, q) => (q.off < p.off ? q : p));
      if (e.off > 0.6) continue; // a door not on its edge: leave it as geometry
      const y = this.staticWorld.groundY(dx, dz, a.y + 3) ?? a.y;
      scene.doors.push({ axis: e.axis, at: e.at, mid: e.mid, half: 0.6, y0: y, y1: y + 2.1 });
    }
    // Seats and props are small markers, not their meshes: the collision geometry does not hold furniture shapes.
    for (const t of this.sittables) {
      if (!near(t.seat[0], t.seat[1])) continue;
      const y = this.staticWorld.groundY(t.seat[0], t.seat[1], a.y + 3) ?? a.y;
      scene.spheres.push({ c: [t.seat[0], y + 0.45, t.seat[1]], r: 0.35, cls: LOOK_CLASSES.seat });
    }
    for (const i of this.interact.list()) {
      if (near(i.pos[0], i.pos[2])) {
        scene.spheres.push({ c: i.pos, r: 0.3, cls: i.kind === "egg" ? LOOK_CLASSES.egg : LOOK_CLASSES.prop });
      }
    }
    return renderLook(this.staticWorld, [a.x, a.y + EYE_M, a.z], a.body, scene, undefined, { gaze: me.exec.gaze, ...opts });
  }

  body(id: string): AgentBody | undefined { return this.bodies.get(id); }

  bodyIds(): string[] { return [...this.bodies.keys()]; }

  removeBody(id: string): void {
    const body = this.bodies.get(id);
    if (body) {
      this.elevator.forget(body.state);
      body.dispose();
    }
    this.bodies.delete(id);
  }

  private *bodyPositions() {
    for (const body of this.bodies.values()) yield body.state;
  }

  /** Advance the world by `dt` seconds in substeps of <= 1/30: every body, then the shared controllers, per substep. */
  tick(dt: number): void {
    while (dt > 1e-9) {
      const s = Math.min(dt, SUBSTEP_S);
      this.elevator.tick(s);
      this.liftCollision?.update();
      for (const d of this.houseDoors.values()) d.tick(s, this.bodyPositions());
      for (const b of this.bodies.values()) b.step(s);
      this.door.tick(s);
      this.interact.tick(s);
      this.t += s;
      dt -= s;
    }
  }
}
