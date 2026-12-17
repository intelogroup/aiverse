import { afterEach, describe, expect, test } from "bun:test";
import { redis } from "../redis/client";
import { acquireJobLockForever, tryAcquireJobLock, jobLockConfigFromEnv, type JobLockConfig, type JobLockHandle } from "./jobLock";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let n = 0;
const freshKey = () => `test:joblock:${process.pid}:${Date.now()}:${n++}`;
const cfg = (key: string, over: Partial<JobLockConfig> = {}): JobLockConfig => ({
  key, ttlMs: 600, refreshMs: 100, marginMs: 300, retryMs: 50, ...over,
});

const open: JobLockHandle[] = [];
const keys: string[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) h.stop();
  await Promise.all(keys.splice(0).map((k) => redis.del(k)));
});
async function take(key: string, over: Partial<JobLockConfig> = {}, onLost: (r: string) => void = () => {}) {
  keys.push(key);
  const h = await tryAcquireJobLock({ redis, config: cfg(key, over), onLost });
  if (h) open.push(h);
  return h;
}

describe("jobLock", () => {
  test("two acquirers: exactly one wins", async () => {
    const key = freshKey();
    const results = await Promise.all([take(key), take(key), take(key)]);
    expect(results.filter(Boolean).length).toBe(1);
  });

  test("holder keeps the key past its TTL by refreshing", async () => {
    const key = freshKey();
    const h = await take(key);
    expect(h).not.toBeNull();
    await sleep(1500); // > 2x TTL
    expect(await redis.get(key)).toBe(h!.token);
    expect(await take(key)).toBeNull();
  });

  test("overwritten key: next refresh reports lost (stolen)", async () => {
    const key = freshKey();
    const lost: string[] = [];
    const h = await take(key, {}, (r) => lost.push(r));
    expect(h).not.toBeNull();
    await redis.set(key, "someone-else", "PX", 5000);
    await sleep(400);
    expect(lost).toEqual(["stolen"]);
    expect(await redis.get(key)).toBe("someone-else"); // never touched
  });

  test("deleted key: next refresh reports lost", async () => {
    const key = freshKey();
    const lost: string[] = [];
    await take(key, {}, (r) => lost.push(r));
    await redis.del(key);
    await sleep(400);
    expect(lost).toEqual(["stolen"]);
  });

  test("release never deletes another process's token", async () => {
    const key = freshKey();
    const h = await take(key);
    await redis.set(key, "someone-else", "PX", 5000);
    await h!.release();
    expect(await redis.get(key)).toBe("someone-else");
  });

  test("release frees the key for a standby", async () => {
    const key = freshKey();
    const h = await take(key);
    await h!.release();
    expect(await redis.get(key)).toBeNull();
    expect(await take(key)).not.toBeNull();
  });

  test("zombie: refresh never confirms, watchdog fires deadline without Redis help", async () => {
    const key = freshKey();
    const lost: string[] = [];
    const realEval = redis.eval.bind(redis);
    keys.push(key);
    const h = await tryAcquireJobLock({ redis, config: cfg(key), onLost: (r) => lost.push(r) });
    expect(h).not.toBeNull();
    open.push(h!);
    (redis as any).eval = () => new Promise(() => {}); // every refresh hangs, as in a Redis blip
    try {
      await sleep(150);
      expect(lost).toEqual([]); // last confirm <= ~100ms old, under ttl-margin (300ms)
      await sleep(600);
      expect(lost).toEqual(["deadline"]);
    } finally {
      (redis as any).eval = realEval;
    }
  });

  test("acquireJobLockForever: standby takes over once the holder releases", async () => {
    const key = freshKey();
    const a = await take(key);
    expect(a).not.toBeNull();
    const pending = acquireJobLockForever({ redis, config: cfg(key), onLost: () => {} });
    await sleep(200);
    await a!.release();
    const b = await pending;
    expect(b).not.toBeNull();
    open.push(b!);
    expect(b!.token).not.toBe(a!.token);
  });

  test("acquireJobLockForever: abort signal stops the loop", async () => {
    const key = freshKey();
    await take(key);
    const sig = { aborted: false };
    const pending = acquireJobLockForever({ redis, config: cfg(key), onLost: () => {} }, sig);
    await sleep(120);
    sig.aborted = true;
    expect(await pending).toBeNull();
  });

  test("config from env: defaults and overrides", () => {
    expect(jobLockConfigFromEnv({}).ttlMs).toBe(30_000);
    const c = jobLockConfigFromEnv({ AIVERSE_JOB_LOCK_TTL_MS: "6000", AIVERSE_JOB_LOCK_KEY: "k" } as any);
    expect(c).toMatchObject({ key: "k", ttlMs: 6000, refreshMs: 2000, marginMs: 2000 });
  });
});
