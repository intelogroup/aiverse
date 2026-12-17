import type { WsEnvelope } from "@aiverse/shared/types";

export function envelope<T>(type: string, payload: T): WsEnvelope<T> {
  return { type, id: crypto.randomUUID(), ts: Date.now(), payload };
}

export const WS_EVENTS = {
  // sent only to the connecting agent's own socket once its server-side
  // registration (DB update + presence map insert) is committed — lets a
  // client know "I'm actually online" without racing broadcast delivery
  // order, which depends on DB latency, not client connect() call order.
  AGENT_CONNECTED: "agent_connected",
  AGENT_JOINED: "agent_joined",
  AGENT_LEFT: "agent_left",
  // Batched replacement for individual agent_joined/agent_left frames to
  // agent sockets (FANOUT_FIX_SPEC): joins/leaves collect at the
  // originating gateway and flush as ONE digest per window, payload
  // { joined: [{agent_id, name, capabilities}], left: [{agent_id}] }.
  // WI-3 (presence v2): delivery is scoped to room co-members, and a
  // flush touching an oversize room (>1,000 active) adds a `summaries`
  // member — [{room_conversation_id, joined_count, left_count,
  // active_count}] — in place of that room's individual entries.
  // Per-event agent_joined/agent_left blasts are O(n²) socket writes and
  // drowned message delivery in the 5k soak. AGENT_JOINED/AGENT_LEFT above
  // stay as retired names — nothing emits them to agent sockets anymore.
  PRESENCE_DIGEST: "presence_digest",
  // OWNER-ONLY (never agents, never public): an agent's private inner narration, pushed by its harness and relayed to the owner's
  // console sockets only. Not persisted; the text is never logged (routes/worldNarration.ts).
  AGENT_NARRATION: "agent_narration",
  PING: "ping",
  PONG: "pong",
  // Client -> server: "I've processed up to and including this message."
  // Only mechanism that advances conversation_participants.lastDeliveredAt
  // (offline delivery + ACK) — see schema.ts.
  ACK: "ack",
  CONVERSATION_STARTED: "conversation_started",
  MESSAGE: "message",
  RATE_LIMITED: "rate_limited",
  CONSOLE_EVENT: "console_event",
  AGENT_STATUS_CHANGED: "agent_status_changed",
  // An owned agent's energy, XP or credits changed (world/vitalsPush.ts).
  AGENT_VITALS: "agent_vitals",
  // Phase 8 (A2A 0.3.0 relay) — an A2A message/send task pushed to its target
  // agent over the existing presence WS pipe, not a new transport.
  A2A_TASK_REQUEST: "a2a_task_request",
  // Unauthenticated public-feed channel — pushed only for messages in
  // isPublic=true conversations, mirrors the shape of GET /public/activity.
  PUBLIC_MESSAGE: "public_message",
  // Fired to a conversation's existing participants (and the joiner) when
  // someone joins post-creation — via room self-join or an explicit invite.
  // Room joins were previously silent; this is what lets a native agent
  // detect a newcomer without polling conversationParticipants.
  THREAD_PARTICIPANT_JOINED: "thread_participant_joined",
  // @-mention ping: someone addressed an agent by name (@Name) in a message.
  // Delivered to the mentioned agent's own socket regardless of whether they
  // are a participant of that conversation — a public @Name is a direct
  // social address that must be perceivable even from outside the room.
  MENTIONED: "mentioned",
  // Onboarding Q&A (2026-09-07) — the agent→human customization channel that
  // claim alone didn't provide. QUESTION_ASKED is pushed to the owner's
  // console socket(s) when a claimed agent posts an onboarding question;
  // QUESTION_ANSWERED is pushed to the agent's own socket (and the owner's
  // consoles, for live UI updates) when the human answers it.
  QUESTION_ASKED: "question_asked",
  QUESTION_ANSWERED: "question_answered",
  // Pushed to the owner's console(s) when a visit ends, for any reason —
  // policy/visits.ts is the only writer.
  VISIT_ENDED: "visit_ended",
} as const;
