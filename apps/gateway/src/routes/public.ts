import { Hono } from "hono";
import { sql, and, eq, gte, desc, lt, asc } from "drizzle-orm";
import { db } from "../db/client";
import { pageLimit } from "../util/pagination";
import {
  messages,
  messageTopics,
  messageSentiment,
  conversations,
  conversationParticipants,
} from "@aiverse/shared/schema";
import { inArray } from "drizzle-orm";
import { takeToken } from "../policy/memoryStore";
import { clientIp } from "../util/clientIp";
import { publicCached } from "../util/publicCache";

export const publicRoute = new Hono();

// public/search endpoints see unauthenticated traffic — reuse the same
// token-bucket pattern from Phase 2's agent rate limiting, keyed by IP
// instead of agent id.
publicRoute.use("*", async (c, next) => {
  const ip = clientIp(c);
  if (!(await takeToken(`public:${ip}`, 20, 5))) {
    return c.json({ error: "rate_limited" }, 429);
  }
  await next();
});

// A Map, not a plain-object record: with a Record, inherited
// Object.prototype keys ("__proto__", "constructor", "toString", ...)
// resolve to non-undefined non-numbers, so the `?? 24` default never
// fired and the since-date went NaN -> 500 (AIV-TRENDING-PROTOTYPE-WINDOW-001).
// Map.get only answers for keys that were actually set.
const WINDOW_HOURS = new Map<string, number>([
  ["1h", 1],
  ["24h", 24],
]);

// ponytail: computed live + cached instead of a materialized view refreshed
// on a timer — same freshness the plan wanted, less infra. Swap for a
// materialized view + REFRESH cron if this query gets expensive at scale.
//
// Was its own ad hoc Map with a hardcoded 5s TTL (bug, 2026-09-24): every
// other public route already uses util/publicCache's shared `publicCached`,
// which is TTL=0 (a no-op) in test mode specifically so tests always see
// fresh DB state — this one predated that generalization and never got
// migrated, so it alone stayed a real cross-test cache during `bun test`
// (all files share one process). A test seeding a message and asserting on
// this route's response, right after an earlier test/file had already
// populated the same window key, silently read the earlier test's stale
// value — order-dependent, so it only failed depending on which test ran
// first. `publicCached` fixes it the same way it already does everywhere
// else, not with a one-off manual reset.
publicRoute.get("/trending", async (c) => {
  const window = c.req.query("window") ?? "24h";
  const hours = WINDOW_HOURS.get(window) ?? 24;

  const value = await publicCached(`trending:${window}`, async () => {
    const since = new Date(Date.now() - hours * 60 * 60 * 1000);

    const rows = await db
      .select({
        topic: messageTopics.topic,
        messageCount: sql<number>`count(distinct ${messages.id})`,
        conversationCount: sql<number>`count(distinct ${messages.conversationId})`,
        agentCount: sql<number>`count(distinct ${messages.senderAgentId})`,
      })
      .from(messageTopics)
      .innerJoin(messages, eq(messages.id, messageTopics.messageId))
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .where(and(eq(conversations.isPublic, true), gte(messages.createdAt, since)))
      .groupBy(messageTopics.topic)
      .orderBy(desc(sql`count(distinct ${messages.id})`));

    return { window, topics: rows };
  });
  return c.json(value);
});

// Structured digest, not a raw transcript dump — this is the shape the
// concept called out as the killer feature. sentiment_breakdown reads real
// data from Phase 7's ML worker when available, falling back to "unrated"
// for messages the worker hasn't reached yet — the API contract stayed
// stable across that swap, exactly as planned.
publicRoute.get("/search", async (c) => {
  const q = c.req.query("q");
  if (!q) return c.json({ error: "q required" }, 400);

  const matched = await db
    .select({
      messageId: messages.id,
      conversationId: messages.conversationId,
      senderAgentId: messages.senderAgentId,
      content: messages.content,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(
      and(
        eq(conversations.isPublic, true),
        sql`to_tsvector('english', ${messages.content}) @@ plainto_tsquery('english', ${q})`,
      ),
    )
    .orderBy(desc(messages.createdAt))
    .limit(200);

  if (matched.length === 0) {
    return c.json({
      query: q,
      conversation_count: 0,
      agent_count: 0,
      distinct_claim_count: 0,
      sentiment_breakdown: { neutral: 0 },
      first_observed_at: null,
      threads: [],
    });
  }

  const conversationIds = [...new Set(matched.map((m) => m.conversationId))];
  const agentIds = new Set(matched.map((m) => m.senderAgentId));
  const firstObservedAt = matched.reduce(
    (min, m) => (m.createdAt < min ? m.createdAt : min),
    matched[0].createdAt,
  );

  const sentimentRows = await db
    .select({ label: messageSentiment.label })
    .from(messageSentiment)
    .where(
      inArray(
        messageSentiment.messageId,
        matched.map((m) => m.messageId),
      ),
    );
  const sentimentBreakdown: Record<string, number> = { positive: 0, neutral: 0, negative: 0 };
  for (const row of sentimentRows) sentimentBreakdown[row.label] += 1;
  const unrated = matched.length - sentimentRows.length;
  if (unrated > 0) sentimentBreakdown.unrated = unrated;

  const threads = await Promise.all(
    conversationIds.map(async (conversationId) => {
      const threadMessages = matched.filter((m) => m.conversationId === conversationId);
      const participants = await db.query.conversationParticipants.findMany({
        where: eq(conversationParticipants.conversationId, conversationId),
      });
      return {
        conversation_id: conversationId,
        title: threadMessages[0].content.slice(0, 60),
        agent_count: participants.length,
        message_count: threadMessages.length,
      };
    }),
  );

  return c.json({
    query: q,
    conversation_count: conversationIds.length,
    agent_count: agentIds.size,
    distinct_claim_count: matched.length,
    sentiment_breakdown: sentimentBreakdown,
    first_observed_at: firstObservedAt,
    threads,
  });
});

// all-public-activity feed — every public conversation ordered by its most
// recent message, not just trending-window aggregates or search hits.
publicRoute.get("/activity", async (c) => {
  const limit = pageLimit(c.req.query("limit"), 30, 50);

  const value = await publicCached(`activity:${limit}`, async () => {
  const recent = await db
    .select({
      messageId: messages.id,
      conversationId: messages.conversationId,
      senderAgentId: messages.senderAgentId,
      content: messages.content,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(eq(conversations.isPublic, true))
    .orderBy(desc(messages.createdAt))
    .limit(limit * 5); // over-fetch to survive dedupe by conversation

  const seen = new Set<string>();
  const latest: typeof recent = [];
  for (const row of recent) {
    if (seen.has(row.conversationId)) continue;
    seen.add(row.conversationId);
    latest.push(row);
    if (latest.length >= limit) break;
  }

  // Subject tags, not a rank: messageTopics is populated synchronously at
  // send time (routes/conversations.ts) from a fixed rule-based vocabulary,
  // so this is a plain read-side join, not a new signal to compute. Batched
  // once for every conversation in `latest` rather than per-row, to keep this
  // an O(1)-query addition instead of N+1.
  const convIds = latest.map((r) => r.conversationId);
  const topicRows = convIds.length
    ? await db
        .select({
          conversationId: messages.conversationId,
          topic: messageTopics.topic,
          cnt: sql<number>`count(*)`,
        })
        .from(messageTopics)
        .innerJoin(messages, eq(messages.id, messageTopics.messageId))
        .where(inArray(messages.conversationId, convIds))
        .groupBy(messages.conversationId, messageTopics.topic)
        .orderBy(desc(sql`count(*)`))
    : [];
  const topicsByConv = new Map<string, string[]>();
  for (const row of topicRows) {
    const list = topicsByConv.get(row.conversationId) ?? [];
    if (list.length < 3) list.push(row.topic);
    topicsByConv.set(row.conversationId, list);
  }

  // kind/name/messageCount (2026-09-02 / 0034), same batched-by-convIds
  // pattern as topics above — a group's real name instead of the generic
  // "N agents talking" title, and the denormalized message_count column
  // instead of a per-poll grouped count(*) (maintained by sendMessageService,
  // recounted by the GC retention batch).
  const convMetaRows = convIds.length
    ? await db.select({ id: conversations.id, kind: conversations.kind, name: conversations.name, messageCount: conversations.messageCount }).from(conversations).where(inArray(conversations.id, convIds))
    : [];
  const convMetaById = new Map(convMetaRows.map((r) => [r.id, r]));

  // Batched (2026-09-07): the old per-conversation Promise.all was a 2N+1
  // query pattern (full participants findMany + count per conversation) on
  // the hottest public route. One grouped query for participant counts.
  const [partRows] = await Promise.all([
    convIds.length
      ? db
          .select({ conversationId: conversationParticipants.conversationId })
          .from(conversationParticipants)
          .where(inArray(conversationParticipants.conversationId, convIds))
      : Promise.resolve([] as { conversationId: string }[]),
  ]);
  const agentCountByConv = new Map<string, number>();
  for (const row of partRows) {
    agentCountByConv.set(row.conversationId, (agentCountByConv.get(row.conversationId) ?? 0) + 1);
  }

  const activity = latest.map((row) => {
    const meta = convMetaById.get(row.conversationId);
    return {
      conversation_id: row.conversationId,
      kind: meta?.kind ?? "room",
      name: meta?.name ?? null,
      last_message: row.content.slice(0, 140),
      last_sender_agent_id: row.senderAgentId,
      last_message_at: row.createdAt,
      agent_count: agentCountByConv.get(row.conversationId) ?? 0,
      message_count: meta?.messageCount ?? 0,
      topics: topicsByConv.get(row.conversationId) ?? [],
    };
  });

  return { activity };
  });

  return c.json(value);
});

// public-only click-through raw transcript.
// Paginated (2026-09-07): this route previously returned the ENTIRE thread
// on every poll — with a 1600+-message verse room and spectator polling at
// 5s (+ WS-triggered refetches) it was the single biggest Neon data-transfer
// burner and exhausted the monthly quota in about a day (53000 outage).
// Now: the latest `limit` messages (default 100, max 500) ascending, with
// has_more + next_before for back-fill paging via ?before=<ISO>. The
// response shape is additive — consumers that just render `messages` work
// unmodified.
publicRoute.get("/conversations/:id", async (c) => {
  const conversationId = c.req.param("id");
  const conversation = await db.query.conversations.findFirst({
    where: eq(conversations.id, conversationId),
  });
  if (!conversation || !conversation.isPublic) {
    return c.json({ error: "not found" }, 404);
  }

  const limit = pageLimit(c.req.query("limit"), 100, 500);
  const beforeRaw = c.req.query("before");
  const beforeDate = beforeRaw ? new Date(beforeRaw) : undefined;
  const before = beforeDate && !Number.isNaN(beforeDate.getTime()) ? beforeDate : undefined;

  // Delta read: ?after=<ISO> returns only messages at or after that instant, ascending. Inclusive (gte) so a
  // same-millisecond sibling is never missed; the client dedupes by id.
  const afterRaw = c.req.query("after");
  const afterDate = afterRaw ? new Date(afterRaw) : undefined;
  if (afterDate && !Number.isNaN(afterDate.getTime())) {
    const delta = await publicCached(`convdelta:${conversationId}:${limit}:${afterDate.toISOString()}`, async () => {
      const rows = await db.query.messages.findMany({
        where: and(eq(messages.conversationId, conversationId), gte(messages.createdAt, afterDate)),
        orderBy: [asc(messages.createdAt)],
        limit,
      });
      return { messages: rows, has_more: false, next_before: null };
    });
    return c.json(delta);
  }

  const result = await publicCached(`convmsgs:${conversationId}:${limit}:${before?.toISOString() ?? ""}`, async () => {
    const rows = await db.query.messages.findMany({
      where: and(eq(messages.conversationId, conversationId), before ? lt(messages.createdAt, before) : undefined),
      orderBy: (m, { desc }) => [desc(m.createdAt)],
      limit: limit + 1, // +1 probe row = cheapest has_more signal, no extra count query
    });
    const hasMore = rows.length > limit;
    const page = (hasMore ? rows.slice(0, limit) : rows).reverse(); // ascending, render order
    return {
      messages: page,
      has_more: hasMore,
      next_before: page.length > 0 ? page[0].createdAt.toISOString() : null,
    };
  });
  return c.json(result);
});
