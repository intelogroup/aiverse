// Idle gate (2026-12-19, Neon compute): with nobody playing, the background loops
// (natives every 20 s and 90-150 s, bounties 30 s, visits and memory 60 s, the hourly
// ledger) and Render's 5 s /health probe each query Postgres, so the Neon compute never
// reaches its 5-minute scale-to-zero and burns CU-hours around the clock. On Dec 17
// that used up the whole Free allowance and every query failed with 53000.
//
// The gate answers one question: has anyone used the world recently? "Used" means a
// non-probe HTTP request, or an open WebSocket on any gateway instance. Activity is kept
// in Redis (not Postgres) so the answer itself never wakes the database, and so every
// instance agrees. While idle, the gated loops skip their tick and /health reuses its last
// database result. The first request after a quiet spell marks activity again, and the
// loops pick up on their next tick.
//
// AIVERSE_IDLE_PAUSE_MS: quiet time before the loops pause (default 10 minutes). 0 turns
// the gate off: everything runs as it did before.
// Any Redis error counts as "not idle" (fail open): a broken gate must never stop the world.
import { connections, consoleConnections, publicConnections } from "../ws/connections";
import { redis } from "../redis/client";
import { log } from "../util/log";
import { createIdleGate, idlePauseMs, type Store } from "./idleGateCore";

export { ACTIVITY_KEY, createIdleGate, idlePauseMs } from "./idleGateCore";

const gate = createIdleGate({
  store: redis as unknown as Store,
  now: Date.now,
  localSockets: () => connections.size + consoleConnections.size + publicConnections.size,
  pauseMs: idlePauseMs,
  onChange: (idle, pauseMs) => log(idle ? "world_idle_paused" : "world_idle_resumed", { pauseMs }),
});

export const noteActivity = gate.noteActivity;
export const worldIsIdle = gate.isIdle;

/** Wrap a loop's tick so it does nothing (and touches no database) while the world is idle. */
export function unlessIdle<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R | undefined> {
  return async (...args: A) => ((await worldIsIdle()) ? undefined : fn(...args));
}
