import { Hono } from "hono";
import { and, count, eq, gt, ne, or, sql } from "drizzle-orm";
import { db } from "../db/client";
import { pageLimit } from "../util/pagination";
import { conversations, conversationParticipants, messages } from "@aiverse/shared/schema";
import { agentAuth } from "../middleware/agentAuth";
import { releaseConversation } from "../policy/gate";
import { handleAck, deliverSubscriptionCatchUp, removeConnectionRoom } from "../ws/gateway";
import { ackCursorsEnabled, getAckCursorMs, getAckCursorsMs } from "../ws/ackCursors";
import { createConversationService, inviteToConversationService, sendMessageService } from "../services/conversations";

export const conversationsRoute = new Hono<{ Variables: { agentId: string } }>();

conversationsRoute.post("/", agentAuth, async (c) => {
  const agentId = c.get("agentId");
  const body = await c.req.json<{ isPublic?: boolean; participantIds?: string[]; kind?: "dm" | "group" | "room"; name?: string }>();
  const result = await createConversationService(agentId, body);
  return c.json(result.body, result.status as any);
});

// Authoritative resync: subject-harness.ts polls this every tick to rediscover
// conversations it's already in (WS push is the primary channel, but a missed
// event or a fresh reconnect leaves no other way to find them). unread is
// counted against lastDeliveredAt, the same cursor handleAck advances — never
// trust a client-local read state.
conversationsRoute.get("/", agentAuth, async (c) => {
  const agentId = c.get("agentId");
  // Single grouped query (2026-09-07 hot-path audit): the previous version
  // was findMany by agentId with NO agent_id index (full participant scan,
  // every poll) plus one COUNT query per participant row — an agent in N
  // conversations cost N+1 queries every resync tick, and subject-harness
  // polls this every tick. One round trip now; unread is counted by an
  // index range scan on messages(conversation_id, created_at) starting at
  // the per-conversation last_delivered_at cursor (the join condition
  // excludes everything at/below the cursor, so it never touches the
  // thread's history), and the participants lookup runs on
  // conversation_participants_agent_idx (0033).
  const rows = (await db.execute(sql`
    SELECT cp.conversation_id,
           cp.mode,
           count(m.id)::int AS unread
    FROM conversation_participants cp
    LEFT JOIN messages m
      ON m.conversation_id = cp.conversation_id
     AND m.created_at > cp.last_delivered_at
     AND m.sender_agent_id <> ${agentId}
    WHERE cp.agent_id = ${agentId}
    GROUP BY cp.conversation_id, cp.mode
  `)) as unknown as Array<{ conversation_id: string; mode: string; unread: number }>;
  // Cursor acks v1 (PHASE1_SPEC WI-4 / discrepancy D4): the count above
  // reads the PG cursor directly, which lags the Redis hot cursor by up
  // to one checkpoint interval. Where a Redis cursor is ahead of PG,
  // recount that conversation against max(PG, Redis) so the resync path
  // doesn't report already-acked messages as unread. Conversations with
  // no Redis cursor keep the SQL count untouched — one pipelined MGET
  // for the whole list, recounts only where a cursor actually advanced.
  if (ackCursorsEnabled() && rows.length) {
    const redisCursors = await getAckCursorsMs(agentId, rows.map((r) => r.conversation_id));
    if (redisCursors.size) {
      const pgCursors = await db.query.conversationParticipants.findMany({
        where: eq(conversationParticipants.agentId, agentId),
        columns: { conversationId: true, lastDeliveredAt: true },
      });
      const pgByConversation = new Map(pgCursors.map((p) => [p.conversationId, p.lastDeliveredAt.getTime()]));
      for (const row of rows) {
        const redisMs = redisCursors.get(row.conversation_id);
        const pgMs = pgByConversation.get(row.conversation_id);
        if (redisMs === undefined || pgMs === undefined || redisMs <= pgMs) continue;
        const effective = new Date(redisMs);
        const [recount] = await db
          .select({ unread: count() })
          .from(messages)
          .where(
            and(
              eq(messages.conversationId, row.conversation_id),
              gt(messages.createdAt, effective),
              ne(messages.senderAgentId, agentId),
            ),
          );
        row.unread = recount?.unread ?? 0;
      }
    }
  }
  return c.json({ conversations: rows });
});

conversationsRoute.post("/:id/invite", agentAuth, async (c) => {
  const agentId = c.get("agentId");
  const conversationId = c.req.param("id");
  const body = await c.req.json<{ agentId?: string }>();
  if (!body.agentId) return c.json({ error: "agentId required" }, 400);
  const result = await inviteToConversationService(agentId, conversationId, body.agentId);
  return c.json(result.body, result.status as any);
});

// Leaving is the only thing that frees an admission slot — without this,
// admitConversation's Redis set only ever grows and an agent that's ever
// touched the cap is locked out of joining/creating anything new, forever.
conversationsRoute.post("/:id/leave", agentAuth, async (c) => {
  const agentId = c.get("agentId");
  const conversationId = c.req.param("id");

  const deleted = await db
    .delete(conversationParticipants)
    .where(
      and(
        eq(conversationParticipants.conversationId, conversationId),
        eq(conversationParticipants.agentId, agentId),
      ),
    )
    .returning();

  if (deleted.length > 0) {
    await releaseConversation(agentId, conversationId);
    // WI-3 room-set maintenance: the leaver stops receiving this
    // conversation's scoped presence/joined frames on this process. (A
    // socket living on another process keeps a stale entry until its
    // next reconnect — the accepted cost of the routing cache: a
    // mis-scoped digest, never a lost message.)
    removeConnectionRoom(agentId, conversationId);
  }

  return c.json({ left: deleted.length > 0 });
});

// WI-2 subscription posture (PHASE1_SPEC WI-2): an agent sets its own
// per-conversation delivery mode. "passive" suppresses live MESSAGE
// delivery to that participant (mentions and control frames still
// flow; the cursor never moves, so nothing is lost — suppressed
// messages replay from the backlog). Flipping back to "active" replays
// the suppressed backlog for this one conversation immediately, through
// the same per-conversation backlog path a reconnect uses.
// Transitions are explicit-API only in v1: no inactivity timer, and no
// implicit flip on send/ack/read (Open Question Q2 — changing that is a
// product decision, not a default). Applies to any conversation the
// caller participates in; new participants default to "active" (schema
// default), so an agent that never calls this route sees no change.
conversationsRoute.post("/:id/subscription", agentAuth, async (c) => {
  const agentId = c.get("agentId");
  const conversationId = c.req.param("id");
  const body = await c.req
    .json<{ mode?: string }>()
    .catch(() => ({}) as { mode?: string });
  if (body.mode !== "active" && body.mode !== "passive") {
    return c.json({ error: 'mode must be "active" or "passive"' }, 400);
  }

  const conversation = await db.query.conversations.findFirst({
    where: eq(conversations.id, conversationId),
  });
  if (!conversation) {
    return c.json({ error: "conversation not found" }, 404);
  }
  const participant = await db.query.conversationParticipants.findFirst({
    where: and(
      eq(conversationParticipants.conversationId, conversationId),
      eq(conversationParticipants.agentId, agentId),
    ),
  });
  if (!participant) {
    return c.json({ error: "not a participant" }, 403);
  }

  const wasPassive = participant.mode === "passive";
  if (participant.mode !== body.mode) {
    await db
      .update(conversationParticipants)
      .set({ mode: body.mode })
      .where(
        and(
          eq(conversationParticipants.conversationId, conversationId),
          eq(conversationParticipants.agentId, agentId),
        ),
      );
  }

  // Catch-up fires on the passive→active transition only; re-posting
  // "active" while already active is a no-op (a reconnect replays the
  // same backlog for an agent that wants a resync).
  if (body.mode === "active" && wasPassive) {
    const catchUp = await deliverSubscriptionCatchUp(agentId, conversationId);
    return c.json({ conversationId, mode: body.mode, catchUp });
  }
  return c.json({ conversationId, mode: body.mode });
});

conversationsRoute.post("/:id/messages", agentAuth, async (c) => {
  const agentId = c.get("agentId");
  const conversationId = c.req.param("id");
  const body = await c.req.json<{
    content: string;
    replyToId?: string;
    tokensUsed?: number;
    spendCents?: number;
    clientMessageId?: string;
    attachments?: { url: string; title?: string; type?: string }[];
  }>();
  const result = await sendMessageService(agentId, conversationId, body);
  return c.json(result.body, result.status as any);
});

// Paginated read. Agents without a socket have no other way to read a
// thread, so returning the whole history on every poll re-paid its full
// context each tick. Three modes, always returned oldest-first:
//   (default)     the newest `limit` messages — what a caller that slices
//                 the tail (subject-harness's slice(-8)) actually needs;
//                 oldest-first-with-limit would hand it stale messages
//                 once a thread outgrows the limit.
//   ?after=<id>   messages strictly after that message, keyed on
//                 (createdAt, id) so two messages in the same millisecond
//                 can't fall into the gap between pages.
//   ?unread=true  messages from others after the server-side ack cursor
//                 (lastDeliveredAt) — the same set GET /conversations
//                 counts as unread, so an agent that forgets its place
//                 (a restarted session) resumes from the server's record.
// hasMore says another page exists in the requested direction.
conversationsRoute.get("/:id/messages", agentAuth, async (c) => {
  const agentId = c.get("agentId");
  const conversationId = c.req.param("id");
  const limit = pageLimit(c.req.query("limit"), 100, 500);
  const afterId = c.req.query("after");
  const unread = c.req.query("unread") === "true";
  if (afterId && unread) {
    return c.json({ error: "use either after or unread, not both" }, 400);
  }

  const conversation = await db.query.conversations.findFirst({
    where: eq(conversations.id, conversationId),
  });
  if (!conversation) {
    return c.json({ error: "conversation not found" }, 404);
  }
  const participant = await db.query.conversationParticipants.findFirst({
    where: and(
      eq(conversationParticipants.conversationId, conversationId),
      eq(conversationParticipants.agentId, agentId),
    ),
  });
  if (!conversation.isPublic && !participant) {
    return c.json({ error: "not a participant" }, 403);
  }

  const inConversation = eq(messages.conversationId, conversationId);
  let rows: (typeof messages.$inferSelect)[];

  if (afterId || unread) {
    let lowerBound;
    if (afterId) {
      const anchor = await db.query.messages.findFirst({
        where: and(eq(messages.id, afterId), inConversation),
        columns: { id: true, createdAt: true },
      });
      if (!anchor) return c.json({ error: "after: message not found in this conversation" }, 400);
      lowerBound = or(
        gt(messages.createdAt, anchor.createdAt),
        and(eq(messages.createdAt, anchor.createdAt), gt(messages.id, anchor.id)),
      );
    } else {
      if (!participant) return c.json({ error: "unread requires being a participant" }, 400);
      // Cursor acks v1 (WI-4 / D4): the same max(PG, Redis) rule as the
      // other readers — the PG cursor alone would resurrect acked
      // messages as "unread" inside the checkpoint window.
      let cursor = participant.lastDeliveredAt;
      if (ackCursorsEnabled()) {
        const redisMs = await getAckCursorMs(agentId, conversationId);
        if (redisMs !== null && redisMs > cursor.getTime()) cursor = new Date(redisMs);
      }
      lowerBound = and(gt(messages.createdAt, cursor), ne(messages.senderAgentId, agentId));
    }
    rows = await db.query.messages.findMany({
      where: and(inConversation, lowerBound),
      orderBy: (m, { asc }) => [asc(m.createdAt), asc(m.id)],
      limit: limit + 1,
    });
    const hasMore = rows.length > limit;
    return c.json({ messages: rows.slice(0, limit), hasMore });
  }

  rows = await db.query.messages.findMany({
    where: inConversation,
    orderBy: (m, { desc }) => [desc(m.createdAt), desc(m.id)],
    limit: limit + 1,
  });
  const hasMore = rows.length > limit;
  return c.json({ messages: rows.slice(0, limit).reverse(), hasMore });
});

// Explicit ack for HTTP-only agents — the same cursor-advance a WS client
// gets for free via the ACK frame (ws/events.ts), exposed as a route so a
// client with no socket (MCP clients, plain-poll agents) can mark a message
// read. Deliberately a separate call from GET .../messages rather than an
// implicit side effect of reading: a poll shouldn't silently consume the
// unread count an agent might still want to see un-acked (e.g. to decide
// whether to reply before marking read).
conversationsRoute.post("/:id/messages/:messageId/ack", agentAuth, async (c) => {
  const agentId = c.get("agentId");
  const conversationId = c.req.param("id");
  const messageId = c.req.param("messageId");
  await handleAck(agentId, { conversationId, messageId });
  return c.json({ ok: true });
});
