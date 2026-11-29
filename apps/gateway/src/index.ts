import { env } from "@aiverse/shared/env";
import { createApp } from "./app";
import { websocket, reconcilePresenceOnBoot, scheduleHeapStats } from "./ws/gateway";
import { ensureRoomsSeeded } from "./db/seed";
import { tryBecomeGatewayLeader, checkGatewayLeadership } from "./db/singleGatewayLock";
import { log, logError } from "./util/log";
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

// PHASE2 WI-6: the 60 s heap stats line is per-process and role-free
// (heap is a per-node budget, not a singleton job), so every gateway
// process starts it at boot, leader and follower alike.
scheduleHeapStats();

// Every process serves HTTP/WS traffic (Redis pub/sub fanout in ws/gateway.ts
// makes that correct across any number of instances). Only the elected
// leader also runs the singleton background jobs below — two processes both
// ticking the same native would double-act it and double-spend its wallet,
// which Redis fanout does nothing to prevent (see singleGatewayLock.ts).
//
// WI-5 (serving-first follower boot): the leader election no longer blocks
// the export at the bottom of this module — Bun only starts serving once
// module evaluation finishes, and tryBecomeGatewayLeader retries for up to
// 30 s by default (the Render deploy-overlap window), so awaiting it here
// used to leave a follower dark for that whole window even though serving
// never depended on the outcome. The election now runs concurrently (see
// the bottom of this file); only the singleton jobs wait for the lock,
// gated additionally on bootPrep so they still start strictly after
// seeding/reconciliation, exactly as the old sequential boot ordered them.
// What still gates serving is bootPrep alone — the same two steps, in the
// same order. Their FAILURE semantics changed on 2026-11-24 (see
// runBootStep below): a step that throws no longer fails module
// evaluation — boot completes degraded and serving starts, where the old
// bare awaits crashed the process before anything was served.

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
// Safety: this tolerance wraps ONLY the two bootPrep steps. The leader
// election is deliberately NOT wrapped — tryBecomeGatewayLeader's own
// throw is already caught by the election IIFE below and treated as "not
// leader" (follower + retry), so singleton jobs can never start on a
// process that doesn't provably hold the advisory lock; the tolerance
// engages only when a boot-prep DB call itself fails, never as a way to
// run leader work without the lock. With a healthy DB every step runs
// exactly as before: same calls, same order, same awaits — only a thrown
// step's outcome differs (skip vs crash).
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

// Live failover (soak test 2026-09-22): with election only at boot, a dead
// leader left the survivors serving traffic with no one persisting messages
// (Postgres frozen while sends kept 201-ing) until some process restarted.
// Followers now retry the lock; the leader re-checks that it still holds it.
// Env-tunable (2026-10-17, Neon compute bridge): on the Free plan every DB
// touch costs a ~5-min scale-to-zero tail, so while the verse is idle the
// check stretches to let the compute sleep between heartbeats. The default
// is the production value; failover latency scales with whatever is set.
const LEADER_CHECK_MS = (() => {
  const v = Number(process.env.AIVERSE_LEADER_CHECK_MS);
  return Number.isFinite(v) && v > 0 ? v : 15_000;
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
  // verse:ingest stream to Postgres. Leader-only like the other singleton
  // jobs — two consumers would still be safe (consumer groups + idempotent
  // persist) but pointless.
  const { scheduleIngestConsumer } = await import("./jobs/ingestConsumer");
  scheduleIngestConsumer();
  // Cursor acks v1 (PHASE1_SPEC WI-4): leader-only checkpoint writer —
  // flushes Redis ack cursors + mention ack sets to Postgres every
  // AIVERSE_ACK_CHECKPOINT_MS (default 30s). Followers still advance
  // Redis cursors on the ack path; only the flush is singleton work.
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
  // Real-world feeds (radio transcription + news aggregation): leader-only
  // like the other singleton jobs — two processes transcribing the same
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
  startLeaderWatchdog();
}

// A leader whose lock session died (network drop, DB-side kill) would keep
// running the singleton jobs while a follower takes the lock — two leaders.
// The scheduled jobs have no stop hooks, so stepping down means exiting and
// letting the supervisor restart this process as a follower. DB errors are
// tolerated for a few checks (a transient blip shouldn't bounce the leader).
function startLeaderWatchdog() {
  let consecutiveErrors = 0;
  setInterval(async () => {
    try {
      const status = await checkGatewayLeadership();
      consecutiveErrors = 0;
      if (status === "reacquired") log("gateway_leader_reacquired", {});
      if (status === "lost") {
        logError("gateway_leader_lost", new Error("another process holds the leader lock; exiting to stop singleton jobs"));
        process.exit(1);
      }
    } catch (err) {
      consecutiveErrors++;
      logError("gateway_leader_check_error", err, { consecutiveErrors });
      if (consecutiveErrors >= 3) process.exit(1);
    }
  }, LEADER_CHECK_MS);
}

// Singleton jobs start only once leadership is held AND boot prep has
// finished — the pre-WI-5 boot sequenced seed/reconcile strictly before
// startSingletonJobs, and that ordering is preserved on every path that
// reaches the jobs (boot win below, or a later failover win).
async function startSingletonJobsAfterPrep() {
  await bootPrep;
  await startSingletonJobs();
}

// Live failover, unchanged from the pre-WI-5 boot: followers retry the lock
// every LEADER_CHECK_MS (single attempt each) and start the singleton jobs
// when they win it.
function startFollowerRetry() {
  let attempting = false;
  const retry = setInterval(async () => {
    if (attempting) return;
    attempting = true;
    try {
      if (await tryBecomeGatewayLeader({ timeoutMs: 0 })) {
        clearInterval(retry);
        log("gateway_leader_failover", {});
        await startSingletonJobsAfterPrep();
      }
    } catch (err) {
      logError("gateway_leader_retry_error", err);
    } finally {
      attempting = false;
    }
  }, LEADER_CHECK_MS);
}

// Boot election, started but NOT awaited (WI-5): this module's export below
// is what makes Bun serve, so evaluation must reach it without waiting out
// the election's deploy-overlap retry window. tryBecomeGatewayLeader is
// invoked synchronously inside this IIFE, so the first attempt starts
// during module evaluation, concurrently with boot prep — leadership
// simply resolves whenever it resolves: an uncontended win lands the
// singleton jobs at
// boot, a loss (or a thrown attempt — logged, then treated as a loss)
// lands this process in the follower retry above. A failure starting the
// singleton jobs after a boot win exits the process: before WI-5 that
// throw surfaced as a failed top-level await and the boot crashed the
// same way, leaving the restart to the supervisor.
const leadership = (async () => {
  let isLeader = false;
  try {
    isLeader = await tryBecomeGatewayLeader();
  } catch (err) {
    logError("gateway_leader_boot_error", err);
  }
  log("gateway_role", { leader: isLeader });
  if (isLeader) {
    await startSingletonJobsAfterPrep();
  } else {
    startFollowerRetry();
  }
})();
leadership.catch((err) => {
  logError("gateway_boot_error", err);
  process.exit(1);
});

// Serving still waits for boot prep (seed + presence reconcile) to
// COMPLETE — it is only the election that moved off the critical path.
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
