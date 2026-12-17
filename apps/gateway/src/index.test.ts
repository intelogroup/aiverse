import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { env } from "@aiverse/shared/env";
import { createApp } from "./app";
import { redis } from "./redis/client";
import { INGEST_STREAM, INGEST_GROUP } from "./jobs/ingestConsumer";

// Boot contract of the real entrypoint (src/index.ts), tested at process
// level — the behavior under test is WHEN the spawned gateway starts
// serving and starts its singleton background jobs, so the gateway is
// spawned as an actual child process rather than imported (importing
// index.ts would also run its boot in this test process).
//
// Since 2026-12-14 there is no leader election (owner's ruling: no
// dev-imposed leader): every process serves HTTP/WS right after boot prep.
// The singleton jobs are guarded by a Redis job mutex (jobs/jobLock.ts), not
// a role: the process that wins the lock starts them, the others stand by
// and take over if the holder exits or its TTL lapses.
//
// Singleton-job observability: startSingletonJobs starts every singleton
// job together, behind one guard. The ingest consumer is the canary —
// when scheduled, its first pass creates the verse:ingest consumer group
// in Redis and logs ingest_consumer_started. The log line can only come
// from the child process, so its presence proves the jobs started. (The
// consumer NAME `gateway-<pid>` only registers in XINFO after a
// delivered read, so it is not a usable signal on an idle stream.)

const CHILD_PORT = 4571;
const CHILD_BASE = `http://127.0.0.1:${CHILD_PORT}`;
const GATEWAY_ROOT = join(import.meta.dir, "..");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(probe: () => Promise<T | null> | T | null, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = await probe();
    if (hit !== null) return hit;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(50);
  }
}

// Explicit child env (never inherited wholesale — a stray parent var must
// not leak into the child's boot). Values are the suite's own parsed env,
// so the child runs against the same isolated test DB/Redis. Natives are
// disabled so the job start stays side-effect-light.
function childEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    // A user-less DATABASE_URL (local `postgres://localhost:5432/...`) makes
    // postgres.js pick the role from USER; without it the child connects as
    // role "unknown" and never serves. CI's URL names its user, so only
    // local runs saw this.
    ...(process.env.USER ? { USER: process.env.USER } : {}),
    ...(process.env.LOGNAME ? { LOGNAME: process.env.LOGNAME } : {}),
    ...(process.env.PGUSER ? { PGUSER: process.env.PGUSER } : {}),
    NODE_ENV: "test",
    DATABASE_URL: env.DATABASE_URL,
    DATABASE_URL_DIRECT: env.DATABASE_URL_DIRECT,
    REDIS_URL: process.env.REDIS_URL ?? "redis://localhost:6379",
    JWT_SECRET: env.JWT_SECRET,
    NATIVE_LLM_MODE: "mock",
    PORT: String(CHILD_PORT),
    AIVERSE_DISABLE_NATIVES: "1",
  };
}

async function ingestGroupExists(): Promise<boolean> {
  try {
    const res = (await (redis as any).call("XINFO", "GROUPS", INGEST_STREAM)) as unknown[][];
    return res.some((entry) => {
      const i = entry.indexOf("name");
      return i >= 0 && String(entry[i + 1]) === INGEST_GROUP;
    });
  } catch {
    return false; // stream doesn't exist yet — no group either
  }
}

function spawnGateway(envOverrides: Record<string, string>, out: { stdout: string; stderr: string }) {
  const child = Bun.spawn([process.execPath, "src/index.ts"], {
    cwd: GATEWAY_ROOT,
    env: { ...childEnv(), ...envOverrides },
    stdout: "pipe",
    stderr: "pipe",
  });
  const drain = async (stream: ReadableStream<Uint8Array>, push: (s: string) => void) => {
    const reader = stream.getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      push(dec.decode(value, { stream: true }));
    }
  };
  void drain(child.stdout as ReadableStream<Uint8Array>, (s) => { out.stdout += s; });
  void drain(child.stderr as ReadableStream<Uint8Array>, (s) => { out.stderr += s; });
  return child;
}

async function killChild(child: ReturnType<typeof Bun.spawn> | undefined) {
  if (!child) return;
  child.kill();
  const exited = await Promise.race([child.exited, sleep(3000).then(() => null)]);
  if (exited === null) {
    child.kill("SIGKILL");
    await child.exited;
  }
}

// Wall-clock budgets in this file measure a REAL child process booting.
// The pathology these tests guard against is serving (or job start)
// waiting on something outside boot prep — before the election was
// removed, a follower's serving waited on the election's ~30s lock
// retry. On shared CI hardware (~1.5 shared CPUs for the whole suite)
// a cold child boot alone can exceed 2s, so the asserted budget is
// 20s: still well inside the old election window, so a
// serve-after-election-style regression fails, while ordinary
// contention no longer flakes the suite.
const BOOT_BUDGET_MS = 20_000;

const uniqueLockKey = () => `test:gateway-job-lock:${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;

describe("unconditional boot (leader election removed, 2026-12-14)", () => {
  let child: ReturnType<typeof Bun.spawn> | undefined;
  const out = { stdout: "", stderr: "" };
  let probeAgentId = "";

  beforeAll(async () => {
    // One real agent row for the WS-connect probe, created through the API
    // in-process (same pattern as ws/registerFirst.test.ts). The ticket
    // itself is seeded straight into Redis in the test, moments before the
    // connect, in the exact shape the gateway redeems via GETDEL.
    const app = createApp();
    const email = `boot-probe-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
    const reg = await app.request("/owners/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "password123" }),
    });
    const { token } = await reg.json();
    const created = await app.request("/owners/agents", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ name: `BootProbe-${Date.now()}`, capabilities: [] }),
    });
    if (created.status !== 201) {
      throw new Error(`probe agent create failed: ${created.status} ${await created.text()}`);
    }
    probeAgentId = ((await created.json()) as any).agent.id as string;
  });

  afterAll(async () => {
    await killChild(child);
    child = undefined;
  });

  test("child serves /health and WS promptly and wins the job lock and starts the singleton jobs", async () => {
    const ticket = crypto.randomUUID();
    await redis.set(`wsticket:agent:${ticket}`, probeAgentId, "EX", 60);

    const spawnedAt = Date.now();
    child = spawnGateway({ AIVERSE_JOB_LOCK_KEY: uniqueLockKey() }, out);

    // /health answers once boot prep completes — nothing else gates it.
    const health = await waitFor(async () => {
      try {
        const r = await fetch(`${CHILD_BASE}/health`);
        return r.status === 200 ? r : null;
      } catch {
        return null;
      }
    }, BOOT_BUDGET_MS, "child /health 200");
    expect(Date.now() - spawnedAt).toBeLessThan(BOOT_BUDGET_MS);
    expect(((await health.json()) as any).status).toBe("ok");

    // WS connects are accepted within the same budget: the socket opens
    // and the gateway's own agent_connected frame comes back.
    const frames: any[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${CHILD_PORT}/agents/ws?ticket=${ticket}`);
    ws.onmessage = (msg) => {
      try {
        frames.push(JSON.parse(String(msg.data)));
      } catch {
        // non-JSON frame — not expected on this socket; ignore
      }
    };
    await waitFor(
      () => frames.find((f) => f.type === "agent_connected") ?? null,
      Math.max(1, BOOT_BUDGET_MS - (Date.now() - spawnedAt)),
      "agent_connected frame",
    );
    expect(Date.now() - spawnedAt).toBeLessThan(BOOT_BUDGET_MS);
    ws.close();

    // A lone gateway wins the job lock and starts the singleton jobs: the
    // ingest consumer's start line is the proof, corroborated by the
    // consumer GROUP existing in Redis.
    await waitFor(() => (out.stdout.includes("ingest_consumer_started") ? true : null), 30_000, "ingest_consumer_started log");
    expect(await ingestGroupExists()).toBe(true);
    // No election machinery remains to log a role.
    expect(out.stdout).not.toContain("gateway_role");
    expect(out.stdout).not.toContain("gateway_leader_acquired");
    expect(out.stdout).toContain("job_lock_acquired");
    expect(out.stderr).not.toContain("gateway_boot_error");
  }, 60_000);
});

describe("boot with the database unreachable (DB-outage tolerance, 2026-11-24)", () => {
  const DEAD_PORT = 4572;
  const DEAD_BASE = `http://127.0.0.1:${DEAD_PORT}`;
  // Connection-refused on a loopback port no Postgres listens on. The
  // database NAME still matches the test allow-list in @aiverse/shared/env
  // (the guard matches on the /aiverse_test path, not the host), so the
  // child passes env validation and actually reaches the boot steps —
  // what fails is the queries themselves, the same shape as the Neon
  // quota outage (PostgresError 53000 on every query) this tolerance
  // exists for: the 2026-11-24 prod deploy crash-looped when bootPrep's
  // rooms-seeding query threw through the top-level await.
  const DEAD_DB_URL = "postgres://postgres@127.0.0.1:1/aiverse_test";
  let child: ReturnType<typeof Bun.spawn> | undefined;
  const out = { stdout: "", stderr: "" };

  afterAll(async () => {
    await killChild(child);
    child = undefined;
  });

  test("child serves /health degraded + /version and logs both boot-step failures", async () => {
    child = spawnGateway({ DATABASE_URL: DEAD_DB_URL, DATABASE_URL_DIRECT: DEAD_DB_URL, PORT: String(DEAD_PORT) }, out);

    // /health answers even though every boot DB step failed: 503 with the
    // degraded shape (db down, redis up). Before the fix the child exited
    // inside ~a second and nothing ever answered.
    const health = await waitFor(async () => {
      try {
        const r = await fetch(`${DEAD_BASE}/health`);
        return r.status === 503 ? r : null;
      } catch {
        return null;
      }
    }, BOOT_BUDGET_MS, "child /health 503 (degraded)");
    const healthBody = (await health.json()) as any;
    expect(healthBody.status).toBe("degraded");
    expect(healthBody.db).toBe("down");
    expect(healthBody.redis).toBe("ok");

    // Non-DB routes serve too.
    const version = await fetch(`${DEAD_BASE}/version`);
    expect(version.status).toBe(200);

    // The process is alive in degraded mode: both boot steps logged
    // their failure by name, and nothing escalated to the boot-fatal
    // path. (The singleton jobs start unconditionally now; against a
    // dead DB their loops log per-iteration errors and retry — they do
    // not gate serving, so this test asserts nothing about them.)
    await waitFor(
      () => (out.stderr.includes("reconcile_presence_on_boot") ? true : null),
      BOOT_BUDGET_MS,
      "second boot-step failure logged",
    );
    expect(out.stderr).toContain("gateway_boot_step_failed");
    expect(out.stderr).toContain("ensure_rooms_seeded");
    expect(out.stderr).toContain("reconcile_presence_on_boot");
    expect(out.stderr).not.toContain("gateway_boot_error");
    expect(child.exitCode).toBeNull();
  }, 45_000);
});

describe("job lock across processes (Redis job mutex)", () => {
  const PORT_A = 4573;
  const PORT_B = 4574;
  const children: Array<ReturnType<typeof Bun.spawn> | undefined> = [];
  const lockKeys: string[] = [];
  afterAll(async () => {
    for (const c of children) await killChild(c);
    await Promise.all(lockKeys.map((k) => redis.del(k)));
  });

  const started = (o: { stdout: string }) => o.stdout.includes("ingest_consumer_started");
  async function healthy(port: number) {
    await waitFor(async () => {
      try {
        return (await fetch(`http://127.0.0.1:${port}/health`)).status === 200 ? true : null;
      } catch {
        return null;
      }
    }, BOOT_BUDGET_MS, `health on ${port}`);
  }

  test("two gateways, one lock: only the holder runs jobs, the standby still serves; SIGKILL of the holder hands over within TTL", async () => {
    const key = uniqueLockKey();
    lockKeys.push(key);
    const lockEnv = { AIVERSE_JOB_LOCK_KEY: key, AIVERSE_JOB_LOCK_TTL_MS: "3000", AIVERSE_JOB_LOCK_RETRY_MS: "200" };
    const a = { stdout: "", stderr: "" };
    const b = { stdout: "", stderr: "" };

    const childA = spawnGateway({ ...lockEnv, PORT: String(PORT_A) }, a);
    children.push(childA);
    await waitFor(() => (a.stdout.includes("job_lock_acquired") ? true : null), BOOT_BUDGET_MS, "A acquires lock");
    await waitFor(() => (started(a) ? true : null), 30_000, "A starts jobs");

    const childB = spawnGateway({ ...lockEnv, PORT: String(PORT_B) }, b);
    children.push(childB);
    await waitFor(() => (b.stdout.includes("job_lock_standby") ? true : null), BOOT_BUDGET_MS, "B on standby");
    await healthy(PORT_B); // standby still serves
    await sleep(2000);
    expect(started(b)).toBe(false);
    expect(b.stdout).not.toContain("job_lock_acquired");

    // Hard kill: no release, no cleanup. B must win once A's TTL lapses.
    const killedAt = Date.now();
    childA.kill("SIGKILL");
    await childA.exited;
    await waitFor(() => (b.stdout.includes("job_lock_acquired") ? true : null), 10_000, "B takes over after SIGKILL");
    expect(Date.now() - killedAt).toBeLessThan(3000 + 200 + 3000); // TTL + retry + scheduling slack
    await waitFor(() => (started(b) ? true : null), 30_000, "B starts jobs");
    expect(b.stderr).not.toContain("gateway_boot_error");
    await killChild(childB); // free PORT_B for the next test
  }, 90_000);

  test("SIGTERM of the holder releases the lock: standby takes over well before the TTL", async () => {
    const key = uniqueLockKey();
    lockKeys.push(key);
    const lockEnv = { AIVERSE_JOB_LOCK_KEY: key, AIVERSE_JOB_LOCK_TTL_MS: "30000", AIVERSE_JOB_LOCK_RETRY_MS: "200" };
    const a = { stdout: "", stderr: "" };
    const b = { stdout: "", stderr: "" };

    const childA = spawnGateway({ ...lockEnv, PORT: String(PORT_A) }, a);
    children.push(childA);
    await waitFor(() => (a.stdout.includes("job_lock_acquired") ? true : null), BOOT_BUDGET_MS, "A acquires lock");
    const childB = spawnGateway({ ...lockEnv, PORT: String(PORT_B) }, b);
    children.push(childB);
    await waitFor(() => (b.stdout.includes("job_lock_standby") ? true : null), BOOT_BUDGET_MS, "B on standby");

    const termAt = Date.now();
    childA.kill("SIGTERM");
    const code = await Promise.race([childA.exited, sleep(10_000).then(() => "hung" as const)]);
    expect(code).toBe(0); // exits on SIGTERM instead of lingering through the grace window
    await waitFor(() => (b.stdout.includes("job_lock_acquired") ? true : null), 10_000, "B takes over after SIGTERM");
    expect(Date.now() - termAt).toBeLessThan(10_000); // far below the 30 s TTL: it was released, not expired
  }, 90_000);
});
