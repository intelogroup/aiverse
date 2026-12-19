// Pure part of the idle gate (see idleGate.ts): no Redis, no sockets, no env, so it is testable on its own.
export const ACTIVITY_KEY = "aiverse:activity:last";
const TOUCH_EVERY_MS = 30_000;

export function idlePauseMs(): number {
  const raw = process.env.AIVERSE_IDLE_PAUSE_MS;
  if (raw === undefined || raw === "") return 10 * 60_000;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : 10 * 60_000;
}

export type Store = { get(key: string): Promise<string | null>; set(key: string, value: string, mode: "EX", seconds: number): Promise<unknown> };
type Deps = { store: Store; now: () => number; localSockets: () => number; pauseMs: () => number; onChange?: (idle: boolean, pauseMs: number) => void };

export function createIdleGate(deps: Deps) {
  let lastLocal = 0;
  let lastTouch = 0;
  let wasIdle: boolean | null = null;

  async function touch(at: number) {
    lastTouch = at;
    const ttl = Math.max(60, Math.ceil((deps.pauseMs() * 2) / 1000));
    await deps.store.set(ACTIVITY_KEY, String(at), "EX", ttl);
  }

  return {
    /** Mark the world as in use. Cheap: Redis is written at most every 30 s per process. */
    noteActivity(): void {
      const at = deps.now();
      lastLocal = at;
      if (at - lastTouch >= TOUCH_EVERY_MS) touch(at).catch(() => { lastTouch = 0; });
    },

    /** True when nobody has used the world for the pause window. Never queries Postgres. */
    async isIdle(): Promise<boolean> {
      const pause = deps.pauseMs();
      if (pause <= 0) return false;
      const at = deps.now();
      let idle: boolean;
      if (deps.localSockets() > 0) {
        // An open socket here keeps every instance's loops running, even while it is quiet.
        if (at - lastTouch >= TOUCH_EVERY_MS) await touch(at).catch(() => {});
        idle = false;
      } else if (at - lastLocal < pause) {
        idle = false;
      } else {
        try {
          const last = Number(await deps.store.get(ACTIVITY_KEY));
          idle = !(Number.isFinite(last) && last > 0 && at - last < pause);
        } catch {
          idle = false;
        }
      }
      if (idle !== wasIdle) {
        if (wasIdle !== null) deps.onChange?.(idle, pause);
        wasIdle = idle;
      }
      return idle;
    },
  };
}

