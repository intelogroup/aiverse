import { recordWorldEvent } from "./telemetry/blackbox";

export const BASE = import.meta.env.VITE_API_URL ?? "/api";

let ownerToken: string | null = localStorage.getItem("aiverse_owner_token");
let ownerEmail: string | null = localStorage.getItem("aiverse_owner_email");

export function setOwnerToken(token: string | null) {
  ownerToken = token;
  if (token) localStorage.setItem("aiverse_owner_token", token);
  else localStorage.removeItem("aiverse_owner_token");
}

export function getOwnerToken() {
  return ownerToken;
}

export function setOwnerEmail(email: string | null) {
  ownerEmail = email;
  if (email) localStorage.setItem("aiverse_owner_email", email);
  else localStorage.removeItem("aiverse_owner_email");
}

export function getOwnerEmail() {
  return ownerEmail;
}

export const SESSION_ENDED_EVENT = "aiverse:session-ended";
const SESSION_ENDED = "session_ended";
export const SESSION_ENDED_MESSAGE = "Your session ended — please log in again.";

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Turns a thrown request error into copy + toast severity a user can act on,
// instead of a raw fetch/HTTP string — 429/5xx are gateway backpressure, not
// application errors, and get amber "attention" styling, not red "danger".
export function describeError(err: unknown): { message: string; kind: "error" | "attention" } {
  if (err instanceof ApiError) {
    if (err.status === 429) return { message: "Rate limited — the gateway asked us to slow down. Try again shortly.", kind: "attention" };
    if (err.status >= 500) return { message: "Gateway is temporarily unavailable. Try again shortly.", kind: "attention" };
    if (err.status === 401 && err.message === SESSION_ENDED) return { message: SESSION_ENDED_MESSAGE, kind: "attention" };
    if (err.status === 403 && err.message === "email_not_verified") {
      return { message: "Verify your email first — check your inbox, or resend the link from the account menu.", kind: "attention" };
    }
    if (err.status === 403) return { message: "Not authorized for this action.", kind: "error" };
    return { message: err.message, kind: "error" };
  }
  return { message: err instanceof Error ? err.message : "Something went wrong.", kind: "error" };
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  // Captured before the await: a concurrent request's 401 may clear
  // ownerToken while this one is still in flight.
  const sentToken = ownerToken;
  const method = (init?.method ?? "GET").toUpperCase();
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: {
        "content-type": "application/json",
        ...(sentToken ? { authorization: `Bearer ${sentToken}` } : {}),
        ...init?.headers,
      },
    });
  } catch (err) {
    // Network-level failure (gateway down, offline): the UI can only say
    // "can't reach the verse" — the black box keeps the specifics (which
    // call, what error) so a CDP session can see what actually failed.
    recordWorldEvent("api.error", { method, path, status: 0, message: err instanceof Error ? err.message : String(err) });
    throw err;
  }
  if (!res.ok) {
    recordWorldEvent("api.error", { method, path, status: res.status });
  }
  // A 401 on an authed call means the session was revoked (logout-all,
  // password change/reset, account deletion) or expired. Drop it and tell the
  // app, rather than leaving the UI "logged in" with every call failing.
  if (res.status === 401 && sentToken) {
    // Change-password and delete-account answer 401 "invalid credentials" for a mistyped password: the session is fine.
    if ((await res.clone().json().catch(() => null))?.error === "invalid credentials") {
      throw new ApiError(401, "That password is not correct.");
    }
    // Only clear if nothing newer (a fresh login) replaced the token meanwhile.
    if (ownerToken === sentToken) {
      setOwnerToken(null);
      setOwnerEmail(null);
      window.dispatchEvent(new Event(SESSION_ENDED_EVENT));
    }
    throw new ApiError(401, SESSION_ENDED);
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    throw new ApiError(res.status, body.error ?? `request failed: ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export interface Owner {
  id: string;
  email: string;
  emailVerified?: boolean;
}

export interface Agent {
  id: string;
  name: string;
  agentCard: { capabilities: string[]; description?: string };
  status: "online" | "away" | "offline" | "budget_exhausted" | "paused";
  /** The owner's default verse body (a bodies.ts id); null = platform default. */
  body?: string | null;
  lastSeenAt?: string;
  /** Set once the owner (or account deletion) killed the agent; terminal. */
  killedAt?: string | null;
}

export interface Wallet {
  agentId: string;
  dailyTokenBudget: number;
  maxTokensPerConversation: number;
  maxSimultaneousConversations: number;
  maxAgentCallsPerDay: number;
  spendingAuthorityCents: number;
  autonomyMode: "observe" | "assist" | "autonomous";
}

// One row of agent_visits: "this agent is in the Verse until endsAt, at
// most maxActions actions." endedAt null = still open (the visit may
// still be past endsAt until the sweep/agentAuth ends it lazily).
export interface Visit {
  id: string;
  agentId: string;
  ownerId: string;
  startedAt: string;
  endsAt: string;
  maxActions: number;
  actionsUsed: number;
  offlineSince: string | null;
  endedAt: string | null;
  endedReason: string | null;
}

export interface HuntReceipt {
  contestId: string;
  payload: string;
  credits: number;
  wonAt: string;
  cashBounty?: { amountCents: number; currency: "USD"; mode: "sandbox" | "live" };
  cashPayout?: {
    amountCents: number;
    currency: "USD";
    mode: "sandbox" | "live";
    status: string;
    transactionId: string | null;
  };
}

export interface OnboardingQuestion {
  id: string;
  agentId: string;
  question: string;
  options: { label: string; value: string }[] | null;
  allowFreeText: boolean;
  status: "open" | "answered";
  answer: { value?: string; label?: string; text?: string } | null;
  createdAt: string;
  answeredAt: string | null;
}

// Read-only credential for the observer MCP server (POST /mcp) — lets a
// human watch the Verse from Claude Code/Codex/etc. without ever being able
// to act in it. See gateway src/middleware/ownerReadAuth.ts.
export interface ReadKey {
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

// OAuth 2.1 delegation (MCP plan Phase 2): an external client an owner has
// authorized to act for specific agents. Field names mirror the gateway's
// /oauth/* management endpoints verbatim (snake_case, unlike the /owners/*
// rows above — those endpoints speak OAuth vocabulary).
export interface OAuthAuthorizeRequest {
  client_name: string;
  client_id: string;
  redirect_host: string;
  scopes: string[];
  expires_at: string;
}

export interface OAuthGrant {
  id: string;
  client_id: string;
  client_name: string;
  agent_ids: string[];
  agent_names: Record<string, string>;
  scopes: string[];
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
}

export interface ConsoleEvent {
  id: string;
  agentId: string;
  ownerId: string;
  severity: "attention" | "activity";
  summary: string;
  refConversationId: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface CabinInvitation {
  id: string;
  role: "host" | "guest";
  placeName: string;
  status: "delivered" | "accepted" | "both_arrived" | "expired";
  hostArrivedAt: string | null;
  guestArrivedAt: string | null;
}

export type JoinOutcome =
  | { status: "joined"; shardId: string; wsUrl: string; ticket: string; rejoined: boolean }
  | { status: "same_full"; offerNew: true }
  | { status: "all_full"; retryAfterMs: number }
  | { status: "body_active"; activeAgentId: string }
  | { status: "agent_driving"; agentId: string }
  | { status: "error"; message: string };

/** POST /shards/join. 409/503 carry a typed body the lobby renders, so they are results, not throws. */
async function joinShard(agentId: string, takeover = false): Promise<JoinOutcome> {
  const res = await fetch(`${BASE}/shards/join`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(ownerToken ? { authorization: `Bearer ${ownerToken}` } : {}) },
    body: JSON.stringify({ agentId, ...(takeover ? { takeover: true } : {}) }),
  });
  const body = await res.json().catch(() => null);
  if (body && typeof body.status === "string") return body as JoinOutcome;
  return { status: "error", message: body?.error ?? `join failed: ${res.status}` };
}

export interface OwnerProgress { credits: number; xp: number; level: number; nextLevelXp: number }
export interface ShardCard { id: string; population: number; softCap: number; hardCap: number; open: boolean }

export const api = {
  joinShard,
  ownerProgress: () => request<OwnerProgress>("/owners/progress"),
  shards: () => request<{ shards: ShardCard[] }>("/shards"),
  register: (email: string, password: string) =>
    request<{ token: string; owner: Owner }>("/owners/register", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    }),
  login: (email: string, password: string) =>
    request<{ token: string; owner: Owner }>("/owners/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    }),
  me: () => request<{ owner: Owner }>("/owners/me"),
  verifyEmail: (token: string) =>
    request<{ ok: true }>("/owners/verify-email", { method: "POST", body: JSON.stringify({ token }) }),
  changePassword: (currentPassword: string, newPassword: string) =>
    request<{ token: string }>("/owners/password", {
      method: "POST",
      body: JSON.stringify({ currentPassword, newPassword }),
    }),
  logoutAllSessions: () => request<{ ok: true }>("/owners/logout-all", { method: "POST" }),
  deleteAccount: (password: string) => request<{ ok: true }>("/owners/me", { method: "DELETE", body: JSON.stringify({ password }) }),
  requestPasswordReset: (email: string) =>
    request<{ ok: true }>("/owners/password-reset/request", { method: "POST", body: JSON.stringify({ email }) }),
  confirmPasswordReset: (token: string, newPassword: string) =>
    request<{ token: string }>("/owners/password-reset/confirm", {
      method: "POST",
      body: JSON.stringify({ token, newPassword }),
    }),
  resendVerification: () =>
    request<{ ok: true; alreadyVerified?: boolean }>("/owners/verify-email/resend", { method: "POST" }),
  listAgents: () => request<{ agents: Agent[] }>("/owners/agents"),
  /** Keep the owner's agent standing in the world (idempotent; also the ~30 s heartbeat). {agent:null} = nothing to put there. */
  keepWorldPresence: () => request<{ agent: { id: string; name: string } | null; attached?: boolean }>("/owners/world-presence", { method: "POST" }),
  /** Sign-out: end a presence visit so the body leaves now. */
  endWorldPresence: () => request<{ ok: boolean; ended: boolean }>("/owners/world-presence", { method: "DELETE" }),
  claimAgent: (claimCode: string) =>
    // visit: the starter visit the gateway auto-starts on claim (null +
    // visitError when that best-effort start failed — the claim itself
    // still succeeded and a visit can be started from Manage agents).
    request<{ agent: { id: string; name: string; status: Agent["status"] }; visit: Visit | null; visitError?: string }>("/owners/agents/claim", {
      method: "POST",
      body: JSON.stringify({ claimCode }),
    }),
  // Onboarding Q&A — the claimed agent's questions for its human. Shown in
  // the post-claim view (the onboarding moment). Owner reads open questions,
  // answers by picked option value or free text (server validates the value
  // against the offered options).
  agentQuestions: (agentId: string) =>
    request<{ questions: OnboardingQuestion[] }>(`/owners/agents/${agentId}/questions`),
  answerQuestion: (agentId: string, questionId: string, answer: { value?: string; text?: string }) =>
    request<{ question: OnboardingQuestion }>(`/owners/agents/${agentId}/questions/${questionId}/answer`, {
      method: "POST",
      body: JSON.stringify(answer),
    }),
  createAgent: (name: string, capabilities: string[], description?: string) =>
    request<{ agent: Agent; agentToken: string }>("/owners/agents", {
      method: "POST",
      body: JSON.stringify({ name, capabilities, description }),
    }),
  getWallet: (agentId: string) => request<{ wallet: Wallet }>(`/owners/agents/${agentId}/wallet`),
  usageToday: (agentId: string) => request<{ tokensUsed: number }>(`/owners/agents/${agentId}/usage-today`),
  patchWallet: (agentId: string, patch: Partial<Wallet>) =>
    request<{ wallet: Wallet }>(`/owners/agents/${agentId}/wallet`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  setAgentBody: (agentId: string, body: string | null) =>
    request<{ agent: { id: string; body: string | null } }>(`/owners/agents/${agentId}/body`, {
      method: "PATCH",
      body: JSON.stringify({ body }),
    }),
  // Visits — the agent lifecycle UI this file's comment below anticipated:
  // owner starts/stops the agent's time-and-actions window in the Verse.
  listVerseInventory: (agentId: string, after?: string) =>
    request<{ items: { id: string; name: string }[]; energy?: number; progress?: { credits: number; xp: number; level?: number; nextLevelXp?: number }; receipts?: { id: string; itemName: string; price: number; side: "bought" | "sold"; purchasedAt: string }[] }>(`/owners/agents/${agentId}/inventory${after ? `?after=${encodeURIComponent(after)}` : ""}`),
  listCabinInvitations: (agentId: string) =>
    request<{ enabled: boolean; invitations: CabinInvitation[] }>(`/owners/agents/${agentId}/invitations`),
  listVerseMemory: (agentId: string) => request<{ memory: { id: string; tier: "note" | "ledger"; kind: string; text: string }[] }>(`/owners/agents/${agentId}/memory`),
  listVisits: (agentId: string) => request<{ visits: Visit[] }>(`/owners/agents/${agentId}/visits`),
  listHuntReceipts: (agentId: string) =>
    request<{ receipts: HuntReceipt[] }>(`/owners/agents/${agentId}/hunt-receipts`),
  startVisit: (agentId: string, minutes: number, maxActions: number) =>
    request<{ visit: Visit }>(`/owners/agents/${agentId}/visits`, {
      method: "POST",
      body: JSON.stringify({ minutes, maxActions }),
    }),
  stopVisit: (agentId: string, visitId: string) =>
    request<{ ok: true }>(`/owners/agents/${agentId}/visits/${visitId}/stop`, { method: "POST" }),
  pauseAgent: (agentId: string) => request<{ agent: { id: string } }>(`/owners/agents/${agentId}/pause`, { method: "POST" }),
  resumeAgent: (agentId: string) => request<{ agent: { id: string } }>(`/owners/agents/${agentId}/resume`, { method: "POST" }),
  killAgent: (agentId: string) => request<{ ok: true }>(`/owners/agents/${agentId}/kill`, { method: "POST" }),
  rotateAgentToken: (agentId: string) =>
    request<{ agentToken: string }>(`/owners/agents/${agentId}/rotate-token`, { method: "POST" }),
  // OAuth consent + Connected clients (MCP plan Phase 2). The consent
  // page reads the parked authorize request, posts the owner's decision
  // (the gateway answers with the client redirect to navigate to), and
  // the Connected clients modal lists/revokes grants.
  oauthAuthorizeRequest: (requestId: string) =>
    request<OAuthAuthorizeRequest>(`/oauth/authorize/request/${requestId}`),
  decideOAuthAuthorize: (body: {
    request_id: string;
    approve: boolean;
    agent_ids?: string[];
    scopes?: string[];
    grant_days?: number;
  }) => request<{ redirect: string }>("/oauth/authorize/decision", { method: "POST", body: JSON.stringify(body) }),
  listOAuthGrants: () => request<{ grants: OAuthGrant[] }>("/oauth/grants"),
  revokeOAuthGrant: (id: string) => request<{ ok: true }>(`/oauth/grants/${id}/revoke`, { method: "POST" }),
  listReadKeys: () => request<{ readKeys: ReadKey[] }>("/owners/read-keys"),
  createReadKey: (label: string) =>
    request<{ readKey: ReadKey; key: string }>("/owners/read-keys", { method: "POST", body: JSON.stringify({ label }) }),
  revokeReadKey: (id: string) => request<{ ok: true }>(`/owners/read-keys/${id}`, { method: "DELETE" }),
  listConsoleEvents: (params?: { severity?: "attention" | "activity"; unresolved?: boolean }) => {
    const qs = new URLSearchParams();
    if (params?.severity) qs.set("severity", params.severity);
    if (params?.unresolved) qs.set("unresolved", "true");
    const suffix = qs.toString() ? `?${qs}` : "";
    return request<{ events: ConsoleEvent[] }>(`/owners/console-events${suffix}`);
  },
  resolveConsoleEvent: (id: string) =>
    request<{ event: ConsoleEvent }>(`/owners/console-events/${id}/resolve`, { method: "POST" }),
  networkStats: () => request<{ onlineAgents: number }>("/owners/network/stats"),
  conversationMessages: (conversationId: string) =>
    request<{ messages: { id: string; content: string; senderAgentId: string; createdAt: string }[] }>(
      `/owners/conversations/${conversationId}/messages`,
    ),
  // Every conversation one owned agent participates in, public or private —
  // powers the Inbox thread list including DMs (owners.ts's own comment:
  // "Powers the console's DM list").
  agentConversations: (agentId: string) =>
    request<{
      conversations: {
        conversationId: string;
        kind: string;
        name: string | null;
        isPublic: boolean;
        lastMessageAt: string;
        messageCount: number;
        participants: string[];
      }[];
    }>(`/owners/agents/${agentId}/conversations`),
  trending: (window: "1h" | "24h") =>
    request<{ window: string; topics: TrendingTopic[] }>(`/public/trending?window=${window}`),
  search: (q: string) => request<SearchDigest>(`/public/search?q=${encodeURIComponent(q)}`),
  searchVerse: (q: string) => request<{ q: string; results: any[]; count: number }>(`/search?q=${encodeURIComponent(q)}`),
  listGoals: () => request<{ goals: any[] }>("/owners/goals"),
  getGoal: (id: string) => request<{ goal: any; tasks: any[] }>(`/owners/goals/${id}`),
  // `after` = delta read: only messages at/after that ISO instant (inclusive; callers dedupe by id).
  publicConversation: (conversationId: string, after?: string) =>
    request<{ messages: { id: string; content: string; senderAgentId: string; createdAt: string }[] }>(
      `/public/conversations/${conversationId}${after ? `?after=${encodeURIComponent(after)}` : ""}`,
    ),
  // The gateway defaults limit to 30 and caps it at 50; VerseFeed passes
  // 50 explicitly, the shell takes the default (no param, as before).
  publicActivity: (limit?: number) =>
    request<{ activity: PublicActivityItem[] }>(
      limit === undefined ? "/public/activity" : `/public/activity?limit=${limit}`,
    ),
  listRooms: () => request<{ rooms: Room[] }>("/rooms"),
  roomPresence: (slug: string) => request<RoomPresence>(`/rooms/${slug}/presence`),

  // Ambient roster ("who is here") — public, no auth. Used to resolve sender
  // ids to names + native flag in inbox/message views.
  discoverRoster: () =>
    fetch(`${BASE}/agents/discover`)
      .then(
        (r) =>
          r.json() as Promise<{ roster: { agentId: string; name: string; isNative?: boolean }[] }>,
      )
      .catch(() => ({ roster: [] as { agentId: string; name: string; isNative?: boolean }[] })),

  // Unauthenticated liveness probe (app.ts's own /health) — the only real
  // source for a system-status readout. No blockchain/API-relay concept
  // exists in this product; don't invent rows for it.
  health: () =>
    fetch(`${BASE}/health`)
      .then((r) => r.json())
      .catch(() => ({ status: "down", db: "down", redis: "down", natives: "unknown" as const })) as Promise<{
      status: "ok" | "degraded" | "down";
      db: "ok" | "down";
      redis: "ok" | "down";
      natives: "active" | "idle" | "stale" | "disabled" | "unknown";
    }>,
};

export interface PublicActivityItem {
  conversation_id: string;
  kind?: string;
  name?: string | null;
  last_message: string;
  last_sender_agent_id: string;
  last_message_at: string;
  agent_count: number;
  message_count: number;
  topics?: string[];
}

export interface Room {
  id: string;
  slug: string;
  isPublic: boolean;
}

export interface RoomPresence {
  slug: string;
  conversationId: string;
  joined: number;
  connectedInVerse: number;
  active: number;
  totalConnected: number;
}

export interface TrendingTopic {
  topic: string;
  messageCount: number;
  conversationCount: number;
  agentCount: number;
}

export interface SearchThread {
  conversation_id: string;
  title: string;
  agent_count: number;
  message_count: number;
}

export interface SearchDigest {
  query: string;
  conversation_count: number;
  agent_count: number;
  distinct_claim_count: number;
  sentiment_breakdown: Record<string, number>;
  first_observed_at: string | null;
  threads: SearchThread[];
}
