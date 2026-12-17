// jobLock.ts — a Redis mutex for the singleton background jobs. NOT a leader
// election: there are no roles, every process serves HTTP/WS, and nothing here
// touches Postgres (so the Neon compute can sleep). It exists because the jobs
// (natives, hunt ticker, feeds, ...) double-act and double-spend if two
// gateway processes run them at once, and a Render deploy overlaps the old and
// new process for up to the shutdown grace window.
//
// Invariant: a process that cannot CONFIRM it still holds the lock must be gone
// before the TTL lapses. The jobs have no stop hooks, so stepping down means
// onLost() -> process.exit. Confirmation does not depend on Redis answering:
// a wall-clock watchdog fires onLost when the last confirmed refresh is older
// than ttlMs - marginMs, even if a refresh call is hung in ioredis's offline
// queue.
import type Redis from "ioredis";
import { log, logError } from "../util/log";

export const DEFAULT_JOB_LOCK_KEY = "aiverse:gateway:singleton-jobs";

// Refresh only while the stored token is ours.
const REFRESH_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("PEXPIRE", KEYS[1], ARGV[2])
end
return 0`;
// Release only a lock we still own.
const RELEASE_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0`;

export interface JobLockConfig {
  key: string;
  ttlMs: number;
  refreshMs: number;
  /** Exit when the last confirmed refresh is older than ttlMs - marginMs. */
  marginMs: number;
  /** Retry interval while another process holds the lock. */
  retryMs: number;
}

export function jobLockConfigFromEnv(e: NodeJS.ProcessEnv = process.env): JobLockConfig {
  const num = (v: string | undefined, d: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : d;
  };
  const ttlMs = num(e.AIVERSE_JOB_LOCK_TTL_MS, 30_000);
  return {
    key: e.AIVERSE_JOB_LOCK_KEY || DEFAULT_JOB_LOCK_KEY,
    ttlMs,
    refreshMs: num(e.AIVERSE_JOB_LOCK_REFRESH_MS, Math.floor(ttlMs / 3)),
    marginMs: num(e.AIVERSE_JOB_LOCK_MARGIN_MS, Math.floor(ttlMs / 3)),
    retryMs: num(e.AIVERSE_JOB_LOCK_RETRY_MS, 5_000),
  };
}

export interface JobLockHandle {
  readonly token: string;
  /** Stop refreshing and watching WITHOUT releasing (the TTL lapses). */
  stop(): void;
  /** Stop, then delete the key if it is still ours. Call right before exit. */
  release(): Promise<void>;
}

export interface JobLockDeps {
  redis: Redis;
  config: JobLockConfig;
  /** Called once if the lock is lost or can no longer be confirmed. */
  onLost: (reason: "stolen" | "deadline") => void;
  now?: () => number;
  token?: string;
}

/** One attempt. Returns a running handle (refresh + watchdog started) or null. */
export async function tryAcquireJobLock(deps: JobLockDeps): Promise<JobLockHandle | null> {
  const { redis, config, onLost } = deps;
  const now = deps.now ?? Date.now;
  const token = deps.token ?? crypto.randomUUID();
  // Timestamp BEFORE the call: Redis starts the TTL when it runs the command,
  // not when the reply reaches us, so a delayed reply must not extend our view.
  const acquiredAt = now();
  const ok = await redis.set(config.key, token, "PX", config.ttlMs, "NX");
  if (ok !== "OK") return null;

  let lastConfirmed = acquiredAt;
  let stopped = false;
  let lostFired = false;
  let refreshing = false;
  const fireLost = (reason: "stolen" | "deadline") => {
    if (lostFired || stopped) return;
    lostFired = true;
    stop();
    onLost(reason);
  };

  const refreshTimer = setInterval(async () => {
    if (refreshing || stopped) return;
    refreshing = true;
    const sentAt = now();
    try {
      const res = await redis.eval(REFRESH_LUA, 1, config.key, token, String(config.ttlMs));
      if (res === 1) lastConfirmed = sentAt;
      else fireLost("stolen");
    } catch (err) {
      // Not fatal on its own: the watchdog decides when "unconfirmed" is too long.
      logError("job_lock_refresh_error", err);
    } finally {
      refreshing = false;
    }
  }, config.refreshMs);

  const watchdogTimer = setInterval(() => {
    if (!stopped && now() - lastConfirmed > config.ttlMs - config.marginMs) fireLost("deadline");
  }, Math.max(50, Math.floor(config.refreshMs / 2)));

  function stop() {
    stopped = true;
    clearInterval(refreshTimer);
    clearInterval(watchdogTimer);
  }

  return {
    token,
    stop,
    async release() {
      stop();
      try {
        await redis.eval(RELEASE_LUA, 1, config.key, token);
      } catch (err) {
        logError("job_lock_release_error", err);
      }
    },
  };
}

/**
 * Block until the lock is won. A held lock is "standby" (logged once), not an
 * error; Redis errors are logged and retried. Never throws.
 */
export async function acquireJobLockForever(deps: JobLockDeps, signal?: { aborted: boolean }): Promise<JobLockHandle | null> {
  let announced = false;
  while (!signal?.aborted) {
    try {
      const handle = await tryAcquireJobLock(deps);
      if (handle) {
        log("job_lock_acquired", { key: deps.config.key });
        return handle;
      }
      if (!announced) {
        announced = true;
        log("job_lock_standby", { key: deps.config.key });
      }
    } catch (err) {
      logError("job_lock_acquire_error", err);
    }
    await new Promise((r) => setTimeout(r, deps.config.retryMs));
  }
  return null;
}
