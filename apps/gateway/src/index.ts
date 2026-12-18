import { env } from "@aiverse/shared/env";
import { createApp } from "./app";
import { websocket, reconcilePresenceOnBoot, scheduleHeapStats } from "./ws/gateway";
import { ensureRoomsSeeded } from "./db/seed";
import { log, logError } from "./util/log";
import { redis } from "./redis/client";
import { acquireJobLockForever, jobLockConfigFromEnv, type JobLockHandle } from "./jobs/jobLock";
import { captureGatewayError, initGatewaySentry } from "./telemetry/sentry";

// Telemetry Phase 1: initialize before the handlers below so a crash
// anywhere in the process can be captured (no-op without SENTRY_DSN).
initGatewaySentry();

// Without these, a crash outside the request-handling path (a background
// job's rejected promise, a bug in a timer callback) produces nothing but
// Bun's default stderr dump — not the structured JSON everything else logs,
// so it can't be grepped or alerted on the same way. uncaughtException still
// exits: the process is in an undefined state per Node's own docs, and
// staying up risks worse damage than a restart. unhandledRejection only
// logs — native-agent ticks and background jobs reject often enough on
// transient DB/Redis blips that exiting on every one would be its own
// availability problem; the process supervisor (Render, systemd, etc.) is
// the actual restart mechanism for the exit-on-exception case below.
process.on("uncaughtException", (err) => {
  logError("uncaught_exception", err);
  captureGatewayError(err);
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  logError("unhandled_rejection", reason);
  captureGatewayError(reason);
});

const app = createApp();

// PHASE2 WI-6: the 60 s heap stats line is per-process (heap is a
// per-node budget, not a singleton job), so it starts at boot,
// unconditionally like everything else in this module.
scheduleHeapStats();

// The gateway serves HTTP/WS traffic (Redis pub/sub fanout in
// ws/gateway.ts) and runs the singleton background jobs below in the
// same process. There is no leader election (removed 2026-12-14,
// owner's ruling: no dev-imposed leader): the jobs start
// unconditionally at boot, so exactly one gateway process must run —
// two processes both ticking the same native would double-act it and
// double-spend its wallet. That is now an operations assumption, not
// something the code enforces.
//
// What gates serving is bootPrep alone — the same two steps, in the
// same order, and the singleton jobs start strictly after it, exactly
// as the old sequential boot ordered them. bootPrep's FAILURE
// semantics changed on 2026-11-24 (see runBootStep below): a step that
// throws no longer fails module evaluation — boot completes degraded
// and serving starts, where the old bare awaits crashed the process
// before anything was served.

// Boot-step DB tolerance (2026-11-24, Jim's word): the Neon quota outage
// (PostgresError 53000 on every query) crash-looped every gateway deploy.
// db:migrate had already been made non-fatal in the Dockerfile, but
// bootPrep's first query (rooms seeding) then threw through the top-level
// await and killed the process seconds into boot. During a DB outage the
// gateway should still SERVE: /health reports the DB down, /version and
// the other non-DB routes answer, and DB-backed routes fail per-request
// (the request path is unchanged) instead of the whole process refusing
// to exist. So each boot-prep step runs failure-tolerant: a throw is
// logged loud (gateway_boot_step_failed, naming the step) and boot
// continues with that step skipped — seeding / presence reconcile simply
// happen on the next boot once the DB is back.
//
// Safety: this tolerance wraps ONLY the two bootPrep steps. The
// singleton jobs start after bootPrep completes regardless of a step's
// outcome — their loops tolerate a dead DB per-iteration and catch up
// once it returns — so a thrown step only skips that step's own work
// (seeding / presence reconcile happen on the next boot). With a
// healthy DB every step runs exactly as before: same calls, same
// order, same awaits — only a thrown step's outcome differs (skip vs
// crash).
async function runBootStep(step: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    logError("gateway_boot_step_failed", err, { step, degraded: true });
  }
}

const bootPrep = (async () => {
  await runBootStep("ensure_rooms_seeded", ensureRoomsSeeded);
  await runBootStep("reconcile_presence_on_boot", reconcilePresenceOnBoot);
})();

let singletonJobsStarted = false;

async function startSingletonJobs() {
  if (singletonJobsStarted) return;
  singletonJobsStarted = true;
  const { scheduleGc } = await import("./jobs/gc");
  scheduleGc();
  const { scheduleOutcomeLedger } = await import("./jobs/outcomeLedger");
  scheduleOutcomeLedger();
  const { scheduleNativeAgents } = await import("./jobs/nativeAgents");
  scheduleNativeAgents();
  // Ingest buffer consumer (perf/redis-hot-path item 1): batch-persists the
  // verse:ingest stream to Postgres. Singleton like the other background
  // jobs — two consumers would still be safe (consumer groups + idempotent
  // persist) but pointless.
  const { scheduleIngestConsumer } = await import("./jobs/ingestConsumer");
  scheduleIngestConsumer();
  // Cursor acks v1 (PHASE1_SPEC WI-4): singleton checkpoint writer —
  // flushes Redis ack cursors + mention ack sets to Postgres every
  // AIVERSE_ACK_CHECKPOINT_MS (default 30s). The ack path itself advances
  // Redis cursors per-request; only the flush is singleton work.
  const { scheduleAckCheckpoint } = await import("./ws/ackCursors");
  scheduleAckCheckpoint();
  // Bazaar (experiment/bazaar): escrow-expiry sweep. Only scheduled when the
  // routes themselves are mounted (see app.ts) — no bazaar_* tables, nothing
  // to sweep.
  if (process.env.AIVERSE_BAZAAR_MODE === "1") {
    const { scheduleBazaarExpiry, scheduleBazaarHouseOrders } = await import("./routes/bazaar");
    scheduleBazaarExpiry();
    // First rung: standing house buy orders, maintained from the house pot
    // (routes/bazaar.ts) so the board an agent sees is never empty.
    scheduleBazaarHouseOrders();
  }
  // Hunt (apps/hunt/GATEWAY-INTEGRATION.md §b.4): the hunt ticker —
  // event transitions, hint ladder, pruning — is a singleton job like
  // the others: two processes must never tick the same hunt. Only
  // scheduled when the routes themselves are mounted.
  if (process.env.AIVERSE_HUNT_MODE === "1") {
    const { scheduleHuntTicker } = await import("./hunt");
    scheduleHuntTicker();
  }
  const { scheduleVisitsSweep } = await import("./jobs/visits");
  scheduleVisitsSweep();
  const { scheduleBountySweep } = await import("./jobs/verseBounties");
  scheduleBountySweep();
  // Real-world feeds (radio transcription + news aggregation): singleton
  // like the other background jobs — two processes transcribing the same
  // station would double-deliver every line. Only scheduled when the
  // feature is turned on; the tools exist either way but hear nothing
  // while no job runs.
  if (process.env.AIVERSE_FEEDS_MODE === "1") {
    const { scheduleFeeds } = await import("./jobs/feedJobs");
    scheduleFeeds();
  }
  // Visit-end memory distillation: drains the queue endVisitRecord
  // enqueues into. Singleton like the other jobs — two processes
  // distilling the same visit would race the claim, and the queue's
  // guarded claim keeps that a no-op rather than a duplicate write, but
  // there is no reason to spend two LLM calls finding out.
  const { scheduleMemoryDistillation } = await import("./jobs/memoryDistillation");
  scheduleMemoryDistillation();
}

// Singleton jobs start once boot prep has finished — the pre-removal
// boot sequenced seed/reconcile strictly before startSingletonJobs,
// and that ordering is preserved.
async function startSingletonJobsAfterPrep() {
  await bootPrep;
  await startSingletonJobs();
}

// Job mutex (jobs/jobLock.ts), not a leader election: every process serves
// HTTP/WS; only the process holding the Redis lock runs the singleton jobs.
// A Render deploy overlaps the old and new process, so the new one stands by
// (retrying) until the old one releases or its lock TTL lapses. Not awaited:
// serving must never wait on the lock. Losing the lock exits the process —
// the jobs have no stop hooks, so exit is the only safe step-down.
let jobLock: JobLockHandle | null = null;
let shuttingDown = false;
const jobLockConfig = jobLockConfigFromEnv();
void (async () => {
  jobLock = await acquireJobLockForever(
    {
      redis,
      config: jobLockConfig,
      onLost: (reason) => {
        logError("job_lock_lost", new Error(`job lock ${reason}; exiting to stop singleton jobs`));
        process.exit(1);
      },
    },
    { get aborted() { return shuttingDown; } },
  );
  if (jobLock && !shuttingDown) await startSingletonJobsAfterPrep();
})().catch((err) => {
  logError("gateway_boot_error", err);
  process.exit(1);
});

// Graceful stop. nativeAgents registers its own SIGTERM listener, and any
// listener suppresses Bun's default exit, so without this the old process
// would keep ticking through the whole deploy grace window. Short wait lets
// that listener finish stopRun(), then the lock is released right before exit
// so the new process takes over immediately instead of waiting out the TTL.
function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  log("gateway_shutdown", { signal });
  setTimeout(async () => {
    await Promise.race([jobLock?.release(), new Promise((r) => setTimeout(r, 1500))]);
    process.exit(0);
  }, 1500);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// Serving waits for boot prep (seed + presence reconcile) to COMPLETE.
// Completion, not success: a failed step has already logged
// gateway_boot_step_failed and been skipped (see runBootStep above), so
// this await resolves and the export below is reached either way.
await bootPrep;

export default {
  port: env.PORT,
  fetch: app.fetch,
  websocket,
  // GATEWAY-INTEGRATION §b.5 (the one behavior-adjacent change in the
  // hunt integration): Bun's 10 s default idle timeout kills a quiet
  // SSE connection before the hunt feed's 15 s heartbeat. 255 s is
  // Bun's max — the standalone hunt entry sets the same value.
  idleTimeout: 255,
};
