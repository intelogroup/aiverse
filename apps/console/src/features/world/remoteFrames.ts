// remoteFrames.ts — the console's side of the viewer stream: keep the last few server poses per body and answer "where is it NOW?".
// Pure (no React, no three) so it is unit tested. The server sends 5-10 poses a second; CastFigure draws every render frame from an
// AgentFrame with no smoothing of its own, so this buffer renders the world a little in the past and interpolates between samples.
import { decodePose, type FramesMessage, type RemotePose, type RosterMessage, type SayMessage } from "@aiverse/world-sim/streamProtocol";
import type { AgentFrame } from "./locomotion";

/** Render this far behind the newest server time (s): two push intervals (the gateway pushes every 150 ms), so one late packet still leaves two samples to blend. */
export const RENDER_DELAY_S = 0.3;
/** When the newest packet is late, a body that was moving keeps going along its heading for at most this long (s), then stops. */
export const EXTRAP_MAX_S = 0.15;
const KEEP = 4;
/** How long a speech bubble stays over a speaker (ms). */
export const BUBBLE_MS = 5000;
/** Above this speed (m/s) the figure plays Walk. */
const WALK_SPEED = 0.05;

/** Lines kept for the HUD's Nearby tab; bubbles expire, this does not. */
export const SAY_LOG_MAX = 50;
export interface SayLine { id: number; name: string; text: string; at: number }

interface Sample { t: number; pose: RemotePose }

const lerp = (a: number, b: number, k: number) => a + (b - a) * k;
function lerpAngle(a: number, b: number, k: number): number {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  else if (d < -Math.PI) d += Math.PI * 2;
  return a + d * k;
}

export class RemoteBodies {
  private samples = new Map<number, Sample[]>();
  private info = new Map<number, { name: string; body: string }>();
  private epoch = "";
  /** serverTime - localTime, smoothed: maps the local clock onto the server's. */
  private offset: number | null = null;
  /** Bumped whenever the set of bodies or names changes, so React re-renders only then. */
  rev = 0;
  apple: FramesMessage["apple"];
  stallProps: FramesMessage["stallProps"];
  teaCupHolder: number | null | undefined;
  /** Speech bubbles: body number -> the line and the local time (ms) it stops showing. */
  private said = new Map<number, { text: string; until: number }>();

  private sayListeners = new Set<(e: { n: number; name: string; text: string }) => void>();

  /** Subscribe to spoken lines (the bubble is only one consumer: agentSpeech.ts speaks them). Returns the unsubscribe. */
  onSay(fn: (e: { n: number; name: string; text: string }) => void): () => void {
    this.sayListeners.add(fn);
    return () => this.sayListeners.delete(fn);
  }

  /** Recent lines, oldest first. A new array on every change, so a reference check is enough. Survives reconnects. */
  says: readonly SayLine[] = [];
  private sayId = 0;

  /** A spoken line: it shows over the speaker for BUBBLE_MS. A newer line replaces an older one. */
  applySay(m: SayMessage, nowMs: number): void {
    for (const e of m.say) {
      this.said.set(e.n, { text: e.text.slice(0, 140), until: nowMs + BUBBLE_MS });
      const name = this.info.get(e.n)?.name ?? "";
      for (const fn of this.sayListeners) { try { fn({ n: e.n, name, text: e.text }); } catch { /* a listener must never break the stream */ } }
    }
    const at = Date.now();
    const lines = m.say.map((e) => ({ id: ++this.sayId, name: this.info.get(e.n)?.name ?? "Someone", text: e.text.slice(0, 140), at }));
    if (lines.length) this.says = [...this.says, ...lines].slice(-SAY_LOG_MAX);
  }

  /** The bubble text for body `n` now, or null. */
  bubble(n: number, nowMs: number): string | null {
    const s = this.said.get(n);
    if (!s) return null;
    if (nowMs >= s.until) { this.said.delete(n); return null; }
    return s.text;
  }

  /** Local clock (s) -> the server time to draw at. Null until the first frame. */
  renderTime(localS: number): number | null {
    return this.offset === null ? null : localS + this.offset - RENDER_DELAY_S;
  }

  applyRoster(r: RosterMessage): void {
    this.info.clear();
    for (const b of r.bodies) this.info.set(b.n, { name: b.name, body: b.body });
    this.rev++;
  }

  applyFrames(m: FramesMessage, localS: number): void {
    if (m.epoch !== this.epoch || (m.key && this.offset !== null && m.t < this.lastT())) { this.samples.clear(); this.offset = null; this.epoch = m.epoch; }
    this.teaCupHolder = m.teaCupHolder;
    this.apple = m.apple;
    this.stallProps = m.stallProps;
    const est = m.t - localS;
    this.offset = this.offset === null ? est : lerp(this.offset, est, 0.1);
    if (m.key) {
      const keep = new Set(m.b.map((t) => t[0]));
      for (const n of [...this.samples.keys()]) if (!keep.has(n)) { this.samples.delete(n); this.rev++; }
    }
    for (const n of m.gone) if (this.samples.delete(n)) this.rev++;
    for (const tup of m.b) {
      const pose = decodePose(tup);
      let list = this.samples.get(pose.n);
      if (!list) { this.samples.set(pose.n, (list = [])); this.rev++; }
      list.push({ t: m.t, pose });
      if (list.length > KEEP) list.shift();
    }
  }

  clear(): void { this.samples.clear(); this.info.clear(); this.said.clear(); this.teaCupHolder = undefined; this.apple = undefined; this.stallProps = undefined; this.offset = null; this.rev++; }

  private lastT(): number {
    let t = -Infinity;
    for (const l of this.samples.values()) t = Math.max(t, l[l.length - 1]?.t ?? -Infinity);
    return t;
  }

  /** Bodies that have a position and a roster entry (the figure needs both: the model and the name). */
  list(): { n: number; name: string; body: string }[] {
    const out: { n: number; name: string; body: string }[] = [];
    for (const n of this.samples.keys()) { const i = this.info.get(n); if (i) out.push({ n, ...i }); }
    return out.sort((a, b) => a.n - b.n);
  }

  /** The body numbered `n0` or above that stands nearest (x, z) at server time `t`, or null. A hidden driver's camera looks for its car with this. */
  nearestFrom(n0: number, x: number, z: number, t: number): number | null {
    let best: number | null = null, bestD = Infinity;
    for (const n of this.samples.keys()) {
      if (n < n0) continue;
      const p = this.sample(n, t);
      if (p && Math.hypot(p.x - x, p.z - z) < bestD) { best = n; bestD = Math.hypot(p.x - x, p.z - z); }
    }
    return best;
  }

  /** The pose at server time `t`: blended between the two samples that bracket it, held before the first, and past the last only a short capped extrapolation (EXTRAP_MAX_S) for a body that was moving. */
  sample(n: number, t: number): RemotePose | null {
    const list = this.samples.get(n);
    if (!list?.length) return null;
    if (t < list[0].t) return { ...list[0].pose, speed: 0 };
    const last = list[list.length - 1];
    if (t >= last.t) {
      // Late packet: a body that really moved between its last two samples keeps its pace (capped) rather than freezing and flipping to idle.
      const prev = list.length > 1 ? list[list.length - 2] : null;
      const moving = prev && last.pose.speed > 0 && (prev.pose.x !== last.pose.x || prev.pose.z !== last.pose.z);
      if (moving) {
        const dt = Math.min(t - last.t, EXTRAP_MAX_S);
        const p = last.pose;
        return { ...p, x: p.x + Math.sin(p.heading) * p.speed * dt, z: p.z + Math.cos(p.heading) * p.speed * dt, speed: t - last.t <= EXTRAP_MAX_S ? p.speed : 0 };
      }
      // A held position has no visible motion, even if the last packet was mid-stride.
      return last.pose.speed === 0 ? last.pose : { ...last.pose, speed: 0 };
    }
    for (let i = list.length - 1; i > 0; i--) {
      const a = list[i - 1], b = list[i];
      if (t >= a.t) {
        const k = (t - a.t) / (b.t - a.t || 1);
        return {
          n, x: lerp(a.pose.x, b.pose.x, k), y: lerp(a.pose.y, b.pose.y, k), z: lerp(a.pose.z, b.pose.z, k),
          heading: lerpAngle(a.pose.heading, b.pose.heading, k),
          speed: a.pose.x === b.pose.x && a.pose.z === b.pose.z ? 0 : lerp(a.pose.speed, b.pose.speed, k),
          // Discrete state does not blend: take the earlier sample's until the later one is reached.
          posture: a.pose.posture, clip: a.pose.clip,
        };
      }
    }
    return last.pose;
  }
}

/** Write a pose into the AgentFrame CastFigure reads (in place; the figure holds the same object). Height is the caller's. */
export function writeRemoteFrame(f: AgentFrame, p: RemotePose): AgentFrame {
  const moving = p.speed > WALK_SPEED;
  f.position[0] = p.x;
  f.position[1] = p.z;
  f.velocity[0] = Math.sin(p.heading) * p.speed;
  f.velocity[1] = Math.cos(p.heading) * p.speed;
  f.speed = p.speed;
  f.heading = p.heading;
  f.state = moving ? "walk" : "idle";
  f.gait = { reverse: false };
  return f;
}
