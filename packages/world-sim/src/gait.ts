// gait.ts — Idle / Walk / Run blend weights and one shared cycle rate from ground speed.
//
// Pure and three-free (like bodyController.ts). CastFigure applies the result to the mixer for frames whose driver
// opts in (`AgentFrame.gait`, set by the City 3 walker); crowd frames never do, so Agora is untouched.
//
// One phase drives both locomotion clips: Walk plays at `cycleRate * walkDuration`, and Run's clock is slaved to
// Walk's phase (+ the measured touchdown offset) so a crossfade never mixes a left-foot plant with a right-foot
// swing. The stride the cycle rate divides by is lerped Walk -> Run with the run weight, so at every speed in the
// blend the planted foot travels backwards at (close to) ground speed.

export interface GaitSpec {
  /** Natural ground speed of the Walk cycle, m/s (bodies.ts walkSpeed). */
  walkSpeed: number;
  /** Natural ground speed of the Run cycle, m/s (bodies.ts runSpeed). */
  runSpeed: number;
  walkDuration: number;
  runDuration: number;
}

export interface GaitTargets {
  idle: number;
  walk: number;
  run: number;
  /** Locomotion cycles per second (one cycle = one stride = two steps). */
  cycleRate: number;
}

/** Below this the body counts as standing; the Idle -> moving fade spans MOVE_LO..MOVE_HI m/s. */
export const MOVE_LO = 0.08;
export const MOVE_HI = 0.35;
/** Slowest Walk playback, as a fraction of the clip's own rate (see cycleRateFor). */
export const MIN_WALK_RATE = 0.3;

const clamp = (v: number, lo: number, hi: number) => (Number.isNaN(v) ? lo : Math.max(lo, Math.min(hi, v)));
export function smoothstep(lo: number, hi: number, x: number): number {
  if (!(hi > lo)) return x >= hi ? 1 : 0;
  const t = clamp((x - lo) / (hi - lo), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Speed band of the Walk -> Run crossfade: pure Walk up to a brisk walk, pure Run a little under run speed. */
export function runBand(spec: GaitSpec): [number, number] {
  return [spec.walkSpeed * 1.25, spec.runSpeed * 0.85];
}

export function gaitTargets(speed: number, spec: GaitSpec): GaitTargets {
  const s = Number.isNaN(speed) ? 0 : Math.max(0, speed);
  const moving = smoothstep(MOVE_LO, MOVE_HI, s);
  const [lo, hi] = runBand(spec);
  const r = smoothstep(lo, hi, s);
  return { idle: 1 - moving, walk: moving * (1 - r), run: moving * r, cycleRate: cycleRateFor(s, r, spec) };
}

/**
 * Cycles per second at ground speed `speed` when Run is `runMix` (0..1) of the locomotion blend: speed / the
 * mixed stride. Starting/stopping never plays slower than MIN_WALK_RATE x the walk cycle nor faster than 1.5x the
 * run cycle. The floor was 0.6 until 2026-11-07: at 0.3 m/s it played the cycle twice as fast as the body moved
 * (planted-sole skate 0.36 m/s, measured with gait_full.mjs); at 0.3 the skate is 0.11 m/s, and the Idle fade
 * (MOVE_LO..MOVE_HI) still hides the slowest part of a start or stop.
 */
export function cycleRateFor(speed: number, runMix: number, spec: GaitSpec): number {
  const walkStride = spec.walkSpeed * spec.walkDuration;
  const runStride = spec.runSpeed * spec.runDuration;
  const stride = walkStride + (runStride - walkStride) * clamp(runMix, 0, 1);
  return clamp((Number.isNaN(speed) ? 0 : Math.max(0, speed)) / stride, MIN_WALK_RATE / spec.walkDuration, 1.5 / spec.runDuration);
}

/** Rate-limited approach of `cur` to `target` (a crossfade of `fadeS` seconds for a full 0 -> 1). */
export function approach(cur: number, target: number, dt: number, fadeS: number): number {
  if (!Number.isFinite(cur) || !Number.isFinite(target) || !Number.isFinite(dt) || !Number.isFinite(fadeS)) {
    return Number.isFinite(target) ? target : 0;
  }
  const step = dt / fadeS;
  return target > cur ? Math.min(target, cur + step) : Math.max(target, cur - step);
}

/** Run clock slaved to the Walk phase (0..1), with the measured Run-minus-Walk touchdown offset. Returns run time (s). */
export function runTimeForWalkPhase(walkPhase: number, runPhaseOffset: number, runDuration: number): number {
  if (!Number.isFinite(runDuration) || runDuration <= 0) return 0;
  const phase = Number.isFinite(walkPhase) ? walkPhase : 0;
  const offset = Number.isFinite(runPhaseOffset) ? runPhaseOffset : 0;
  const p = (((phase + offset) % 1) + 1) % 1;
  return p * runDuration;
}
