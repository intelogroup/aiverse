import { redis } from "../redis/client";
import { createShardDirectory } from "@aiverse/shard-directory";

// The directory logic (key layout, Lua, join) lives in packages/shard-directory so the shard host can share it; this binds the
// gateway's Redis client. See that package's header for the key contract.
export {
  HARD_CAP, SOFT_CAP, LEASE_TTL_S, TICKET_TTL_S, RETRY_AFTER_MS, candidateOrder,
  type LiveShard, type Candidate, type AdmitResult, type JoinResult,
} from "@aiverse/shard-directory";

export const { admit, refreshSeat, releaseSeat, listLiveShards, joinShard, redeemTicket } = createShardDirectory(redis);
