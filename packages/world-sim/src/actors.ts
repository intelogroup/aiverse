// Physical bodies are owned by a mounted world, not by the social-agent roster.
// This registry is physics truth; callers must apply visibility before exposing it to agents.
import type { Hit, Vec3, WalkerState, WalkInput, World } from "./walker";

export interface ActorBody {
  id: string;
  position: Vec3;
  velocity: [number, number];
  radius: number;
  height: number;
  updatedAtMs: number;
  /** False for anchored residents; a mobile actor remains mobile while yielding or paused. */
  mobile?: boolean;
  /** Explicitly selected gesture, present while its clip plays. */
  gesture?: string;
}
export interface CrossingThreat {
  id: string;
  timeToClosest: number;
  clearance: number;
  /** Stable priority prevents both moving bodies yielding to each other. Static bodies always have priority. */
  shouldYield: boolean;
  /** Relative to travel, both head-on actors choose their own right-hand side. */
  preferredSide: "right";
}
const clock = () => performance.now();
const EPS = 1e-6;

/** Predicted closest separation under constant velocities; advisory only, swept collision stays authoritative. */
export function crossingThreat(self: ActorBody, other: ActorBody, horizon = 2, margin = 0.2): CrossingThreat | null {
  if (self.id === other.id || !verticalOverlap(self.position[1], self.height, other)) return null;
  const dx = other.position[0] - self.position[0], dz = other.position[2] - self.position[2];
  const vx = other.velocity[0] - self.velocity[0], vz = other.velocity[1] - self.velocity[1];
  const vv = vx * vx + vz * vz;
  const t = vv > EPS ? Math.max(0, Math.min(horizon, -(dx * vx + dz * vz) / vv)) : 0;
  const clearance = Math.hypot(dx + vx * t, dz + vz * t) - self.radius - other.radius;
  if (clearance > margin) return null;
  return { id: other.id, timeToClosest: t, clearance,
    shouldYield: other.mobile === false || self.id > other.id, preferredSide: "right" };
}
/** Shared fast avoidance policy. Physics still checks the sidestep against walls and bodies.
 * Use a stable mobile/static flag: yielding must not accidentally grant the other agent higher priority.
 */
export function avoidActorInput(self: ActorBody, others: ActorBody[], wanted: WalkInput): WalkInput {
  if (wanted.forward <= 0 && wanted.strafe === 0) return wanted;
  const heading = wanted.faceHeading ?? Math.atan2(self.velocity[0], self.velocity[1]);
  const desired = { ...self, velocity: [Math.sin(heading) * 1.3 * wanted.forward, Math.cos(heading) * 1.3 * wanted.forward] as [number, number] };
  const threats = others.map(other => crossingThreat(desired, other)).filter(t => t?.shouldYield);
  if (!threats.length) return wanted;
  // Move clear early rather than park on the narrow centre line. Collision and route revalidation
  // retain authority; this advisory never teleports or overrides blocked movement.
  return { ...wanted, forward: 0, strafe: .7, run: false };
}
function verticalOverlap(y: number, height: number, other: ActorBody): boolean {
  return y < other.position[1] + other.height - EPS && y + height > other.position[1] + EPS;
}

/** Swept horizontal discs with vertical bounds. A fast move cannot jump across another body. */
export function actorHit(from: Vec3, to: Vec3, radius: number, height: number, other: ActorBody): Hit | null {
  if (!verticalOverlap(from[1], height, other) && !verticalOverlap(to[1], height, other)) return null;
  const x = from[0] - other.position[0], z = from[2] - other.position[2];
  const dx = to[0] - from[0], dz = to[2] - from[2], r = radius + other.radius;
  const startDist = Math.hypot(x, z), endDist = Math.hypot(x + dx, z + dz);
  if (startDist < r - EPS) {
    if (endDist >= r && endDist > startDist) return null;
    const nx = startDist > EPS ? x / startDist : (Math.hypot(dx, dz) > EPS ? -dx / Math.hypot(dx, dz) : 1);
    const nz = startDist > EPS ? z / startDist : (Math.hypot(dx, dz) > EPS ? -dz / Math.hypot(dx, dz) : 0);
    return { nx, nz, depth: Math.max(0, r - endDist) };
  }
  const a = dx * dx + dz * dz;
  if (a < EPS) return null;
  const b = 2 * (x * dx + z * dz), c = x * x + z * z - r * r;
  const disc = b * b - 4 * a * c;
  if (disc <= 0 || b >= 0) return null;
  const t = (-b - Math.sqrt(disc)) / (2 * a);
  if (t < -EPS || t > 1) return null;
  const cx = x + dx * Math.max(0, t), cz = z + dz * Math.max(0, t);
  const d = Math.hypot(cx, cz);
  return { nx: cx / d, nz: cz / d, depth: Math.max(0, r - endDist) };
}

/** Uniform hash grid over x/z. Queries touch only nearby cells instead of every body; results are re-ordered by
 *  insertion sequence so first-hit and iteration order match a plain Map scan exactly (the sim must stay deterministic). */
const CELL = 8;
const cellOf = (x: number, z: number): number => (Math.floor(x / CELL) + 32768) * 65536 + (Math.floor(z / CELL) + 32768);

export class ActorRegistry {
  private bodies = new Map<string, ActorBody>();
  private cells = new Map<number, Set<string>>();
  private meta = new Map<string, { cell: number; seq: number }>();
  private seq = 0;
  private maxRadius = 0;   // only grows: a safe bound for how far past a cell a body can reach
  readonly ttlMs: number;
  private readonly now: () => number;
  constructor(ttlMs = 2000, now = clock) { this.ttlMs = ttlMs; this.now = now; }
  publish(body: ActorBody): void {
    if (!body.id || ![...body.position, ...body.velocity, body.radius, body.height, body.updatedAtMs].every(Number.isFinite)
      || body.radius <= 0 || body.height <= 0) throw new Error("invalid actor body");
    const previous = this.bodies.get(body.id);
    if (previous && body.updatedAtMs < previous.updatedAtMs) return;
    this.bodies.set(body.id, { ...body, position: [...body.position], velocity: [...body.velocity] });
    if (body.radius > this.maxRadius) this.maxRadius = body.radius;
    const cell = cellOf(body.position[0], body.position[2]), m = this.meta.get(body.id);
    if (!m) { this.meta.set(body.id, { cell, seq: this.seq++ }); this.cellSet(cell).add(body.id); }
    else if (m.cell !== cell) { this.cells.get(m.cell)?.delete(body.id); this.cellSet(cell).add(body.id); m.cell = cell; }
  }
  private cellSet(cell: number): Set<string> { let s = this.cells.get(cell); if (!s) this.cells.set(cell, s = new Set()); return s; }
  private drop(id: string): void {
    const m = this.meta.get(id);
    if (m) { const s = this.cells.get(m.cell); s?.delete(id); if (s && !s.size) this.cells.delete(m.cell); this.meta.delete(id); }
    this.bodies.delete(id);
  }
  /** Live-body candidates within `reach` (+ the largest body radius) of x/z, in insertion order. */
  private candidates(x: number, z: number, reach: number): ActorBody[] {
    const r = reach + this.maxRadius, x0 = Math.floor((x - r) / CELL), x1 = Math.floor((x + r) / CELL), z0 = Math.floor((z - r) / CELL), z1 = Math.floor((z + r) / CELL);
    if ((x1 - x0 + 1) * (z1 - z0 + 1) > this.cells.size) return [...this.bodies.values()];   // query wider than the occupied grid: a plain scan is cheaper
    const ids: { seq: number; id: string }[] = [];
    for (let cx = x0; cx <= x1; cx++) for (let cz = z0; cz <= z1; cz++) {
      const s = this.cells.get((cx + 32768) * 65536 + (cz + 32768));
      if (s) for (const id of s) ids.push({ seq: this.meta.get(id)!.seq, id });
    }
    ids.sort((a, b) => a.seq - b.seq);
    return ids.map((e) => this.bodies.get(e.id)!);
  }
  publishWalker(id: string, state: Pick<WalkerState, "x" | "y" | "z" | "vx" | "vz">, radius = 0.4, height = 1.7, mobile = true, gesture?: string): void {
    this.publish({ id, position: [state.x, state.y, state.z], velocity: [state.vx, state.vz], radius, height, mobile, gesture, updatedAtMs: this.now() });
  }
  remove(id: string): void { this.drop(id); }
  clear(): void { this.bodies.clear(); this.cells.clear(); this.meta.clear(); }
  list(now = this.now()): ActorBody[] {
    for (const [id, body] of [...this.bodies]) if (now - body.updatedAtMs > this.ttlMs) this.drop(id);
    return [...this.bodies.values()].map(b => ({ ...b, position: [...b.position], velocity: [...b.velocity] }));
  }
  nearby(selfId: string, position: Vec3, range: number, now = this.now()): ActorBody[] {
    // Called once per body per tick: test the live bodies in place and copy only the few in range (list() would copy all N each time).
    const out: ActorBody[] = [];
    for (const b of this.candidates(position[0], position[2], range)) {
      if (b.id === selfId || now - b.updatedAtMs > this.ttlMs) continue;
      if (Math.hypot(b.position[0] - position[0], b.position[1] - position[1], b.position[2] - position[2]) <= range) out.push({ ...b, position: [...b.position], velocity: [...b.velocity] });
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }
  /** `selfId` (one id, or several: a car skips its own discs and its driver) names the actors that do not block this mover. */
  wrapWorld<T extends World>(world: T, selfId: string | string[], height = 1.7): T {
    const skip = new Set(Array.isArray(selfId) ? selfId : [selfId]);
    return Object.assign({}, world, { blocked: (from: Vec3, to: Vec3, radius: number): Hit | null => {
      const staticHit = world.blocked(from, to, radius);
      if (staticHit) return staticHit;
      // Read-only walk over the live bodies: this runs for every collision probe of every walker and car in a tick, so
      // list()'s deep copy of all N bodies made the tick O(N^2) in allocations (profiled: 55% of tick time at 500 bodies).
      // Expired bodies are skipped here and deleted by the next list().
      const now = this.now(), reach = radius + Math.hypot(to[0] - from[0], to[2] - from[2]);
      for (const body of this.candidates(from[0], from[2], reach)) {
        if (now - body.updatedAtMs > this.ttlMs || skip.has(body.id)) continue;
        if (Math.abs(body.position[0] - from[0]) > reach + body.radius || Math.abs(body.position[2] - from[2]) > reach + body.radius) continue;   // too far to touch this move
        const hit = actorHit(from, to, radius, height, body);
        if (hit) return hit;
      }
      return null;
    } });
  }
}
