import Redis from "ioredis";
import { createShardHost } from "@aiverse/shard-directory";

// Opt-in shard-host mode (docs/SHARD-HOST-DESIGN.md). Without SHARD_ID the sim runs exactly as before: no Redis, no registration.
//   SHARD_ID        this world copy's id (e.g. "s01")
//   SHARD_WS_URL    public WebSocket URL players are sent to
//   REDIS_URL       the directory's Redis (same one the gateway uses)
//   SHARD_DRAIN_MS  grace between "stop admitting" and deregistering on SIGTERM (default 5000)
export type RunningShardHost = { shutdown: () => Promise<void> };

export async function startShardHost(env: Record<string, string | undefined>): Promise<RunningShardHost | null> {
  const id = env.SHARD_ID?.trim();
  if (!id) return null;
  const wsUrl = env.SHARD_WS_URL?.trim();
  if (!wsUrl) throw new Error("SHARD_WS_URL is required when SHARD_ID is set");
  const redisUrl = env.REDIS_URL?.trim();
  if (!redisUrl) throw new Error("REDIS_URL is required when SHARD_ID is set");
  const drainMs = Math.max(0, Number(env.SHARD_DRAIN_MS ?? 5000) || 0);

  const redis = new Redis(redisUrl);
  const host = createShardHost(redis, { id, wsUrl });
  await host.start();
  console.log(JSON.stringify({ event: "shard_registered", id, wsUrl }));

  let closing: Promise<void> | null = null;
  return {
    shutdown: () => (closing ??= (async () => {
      await host.drain();
      await Bun.sleep(drainMs);
      await host.stop();
      await redis.quit();
      console.log(JSON.stringify({ event: "shard_deregistered", id }));
    })()),
  };
}
