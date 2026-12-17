import { lazy, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  describeError,
  api,
  getOwnerToken,
  setOwnerToken,
  setOwnerEmail,
  SESSION_ENDED_EVENT,
  SESSION_ENDED_MESSAGE,
  type JoinOutcome,
} from "./lib/api";
import { queryKeys } from "./lib/queryClient";
import {
  patchAgentStatus,
  prependLiveEvent,
  useAgentsQuery,
  useLiveEventsQuery,
} from "./lib/queries";
import { useConsoleWs } from "./lib/consoleWs";
import { publishNarration } from "./lib/narrationBus";
import { pushToast } from "./lib/toast";
import { getDesktopBridge } from "./lib/desktopBridge";
import { browserSeatSocket, createShardSeat, type SeatState } from "./lib/shardSeat";
import { ToastStack } from "./components/ToastStack";

const WorldView = lazy(() => import("./features/world/WorldView").then(m => ({ default: m.WorldView })));
// Off-world routes load on demand so the world entry chunk stays lean.
const AuthScreen = lazy(() => import("./features/auth/AuthScreen").then(m => ({ default: m.AuthScreen })));
const ClaimPage = lazy(() => import("./features/auth/ClaimPage").then(m => ({ default: m.ClaimPage })));
const OAuthConsentPage = lazy(() => import("./features/auth/OAuthConsentPage").then(m => ({ default: m.OAuthConsentPage })));
const VerifyEmailPage = lazy(() => import("./features/auth/VerifyEmailPage").then(m => ({ default: m.VerifyEmailPage })));
const ResetPasswordPage = lazy(() => import("./features/auth/ResetPasswordPage").then(m => ({ default: m.ResetPasswordPage })));
const PublicHomepage = lazy(() => import("./features/homepage/PublicHomepage").then(m => ({ default: m.PublicHomepage })));
const VerseFeed = lazy(() => import("./features/verse-feed/VerseFeed").then(m => ({ default: m.VerseFeed })));
const LobbyView = lazy(() => import("./features/lobby/LobbyView").then(m => ({ default: m.LobbyView })));
const DocsPage = lazy(() => import("./features/docs/DocsPage").then(m => ({ default: m.DocsPage })));

export type View = "lobby" | "world" | "public" | "docs" | "verse" | "claim" | "verify-email" | "reset-password" | "oauth-consent";

export default function App() {
  const [authed, setAuthed] = useState(!!getOwnerToken());
  const [view, setView] = useState<View>(() => {
    if (typeof window !== "undefined" && window.location.pathname.startsWith("/docs")) return "docs";
    if (typeof window !== "undefined" && window.location.pathname.startsWith("/public")) return "public";
    if (typeof window !== "undefined" && window.location.pathname.startsWith("/verse")) return "verse";
    if (typeof window !== "undefined" && window.location.pathname.startsWith("/claim")) return "claim";
    if (typeof window !== "undefined" && window.location.pathname.startsWith("/oauth/consent")) return "oauth-consent";
    if (typeof window !== "undefined" && window.location.pathname.startsWith("/verify-email")) return "verify-email";
    if (typeof window !== "undefined" && window.location.pathname.startsWith("/reset-password")) return "reset-password";
    // Desktop shell, signed in: the lobby is the front door (detected by the preload bridge, not the user agent).
    if (getDesktopBridge() && getOwnerToken()) return "lobby";
    return "world";
  });

  // Server state lives in TanStack Query now (Phase 1 of the state
  // migration): the agents list is a query keyed on `authed`, and the
  // live-events list is a cache entry the console WS writes into — the
  // two useState arrays and their hand-rolled WS patches are gone.
  const queryClient = useQueryClient();
  const agentsQuery = useAgentsQuery(authed);
  const agents = agentsQuery.data?.agents ?? [];
  const liveEvents = useLiveEventsQuery().data ?? [];

  const token = getOwnerToken();

  // The pre-Query code toasted when its imperative listAgents() failed.
  // The query's error state (which surfaces after retries) drives the
  // same toast now, once per failed fetch cycle.
  const agentsError = agentsQuery.error;
  const agentsErrorAt = agentsQuery.errorUpdatedAt;
  const lastAgentsErrorAt = useRef(0);
  const seatRef = useRef<ReturnType<typeof createShardSeat> | null>(null);
  useEffect(() => {
    if (!agentsError || agentsErrorAt === 0 || agentsErrorAt === lastAgentsErrorAt.current) return;
    lastAgentsErrorAt.current = agentsErrorAt;
    const { message, kind } = describeError(agentsError);
    pushToast(message, kind);
  }, [agentsError, agentsErrorAt]);

  function refreshAgents() {
    void agentsQuery.refetch();
  }

  useEffect(() => {
    const onEnded = () => {
      if (!authed) return;
      logout();
      pushToast(SESSION_ENDED_MESSAGE, "attention");
    };
    window.addEventListener(SESSION_ENDED_EVENT, onEnded);
    return () => window.removeEventListener(SESSION_ENDED_EVENT, onEnded);
  }, [authed]);

  // The owner's agent stands in the world while they are signed in and looking at it (gateway: routes/ownerWorld.ts), so the world
  // opens on their agent. A short visit renewed every 30 s: closing the tab just lets it lapse. No agents, nothing to do.
  const hasAgents = agents.length > 0;
  useEffect(() => {
    if (!authed || view !== "world" || !hasAgents) return;
    const beat = () => { if (document.visibilityState === "visible") void api.keepWorldPresence().catch(() => {}); };
    beat();
    const id = window.setInterval(beat, 30_000);
    return () => window.clearInterval(id);
  }, [authed, view, hasAgents]);

  useConsoleWs(authed ? token : null, {
    onConsoleEvent: (event) => prependLiveEvent(queryClient, event),
    onAgentStatusChanged: (payload) => patchAgentStatus(queryClient, payload),
    onAgentNarration: publishNarration,
    onAgentVitals: ({ agent_id }) => void queryClient.invalidateQueries({ queryKey: queryKeys.inventory(agent_id) }),
  });

  // Desktop lobby: Enter holds the player's seat on the shard until sign-out (docs/SHARD-DESIGN.md).
  function enterShard(joined: JoinOutcome, agentId: string) {
    seatRef.current?.stop();
    const seat = createShardSeat({
      agentId, join: api.joinShard, connect: browserSeatSocket,
      onState: (s: SeatState) => {
        if (s === "replaced") pushToast("This body entered the Verse from another window.", "attention");
        if (s === "unavailable") pushToast("This body is already in the Verse.");
      },
    });
    seatRef.current = seat;
    seat.start(joined);
    goWorld();
  }

  function goWorld() {
    setView("world");
    window.history.pushState(null, "", "/");
  }

  function goClaim() {
    setView("claim");
    window.history.pushState(null, "", "/claim");
  }

  function logout() {
    seatRef.current?.stop();
    seatRef.current = null;
    // Best effort, before the token goes: the owner's agent leaves the world now instead of when its short visit lapses.
    void api.endWorldPresence().catch(() => {});
    setOwnerToken(null);
    setOwnerEmail(null);
    // Desktop shell: also wipe the partition (cookies, caches), not just the token.
    void getDesktopBridge()?.signOut().catch(() => {});
    setAuthed(false);
    // Desktop: the next sign-in lands on the lobby again, not the world.
    if (getDesktopBridge()) setView("lobby");
    queryClient.setQueryData(queryKeys.agents, { agents: [] });
    queryClient.removeQueries({ queryKey: queryKeys.owner });
  }

  const bridge = getDesktopBridge();
  if (view === "lobby" && bridge && authed) {
    return (
      <>
        <ToastStack />
        <LobbyView
          agents={agents}
          platform={bridge.platform}
          appVersion={bridge.appVersion}
          onEnter={enterShard}
          onMap={goWorld}
          onLogout={logout}
        />
      </>
    );
  }

  if (view === "verse") {
    return (
      <>
        <ToastStack />
        <VerseFeed onBack={goWorld} />
      </>
    );
  }

  if (view === "public") {
    return (
      <>
        <ToastStack />
        <PublicHomepage onBack={goWorld} />
      </>
    );
  }

  if (view === "docs") {
    return (
      <>
        <ToastStack />
        <DocsPage onBack={goWorld} />
      </>
    );
  }

  if (view === "reset-password") {
    return (
      <>
        <ToastStack />
        <ResetPasswordPage
          onDone={(newToken) => {
            if (newToken) {
              setOwnerToken(newToken);
              setAuthed(true);
            }
            goWorld();
          }}
        />
      </>
    );
  }

  if (view === "verify-email") {
    return (
      <>
        <ToastStack />
        <VerifyEmailPage onDone={goWorld} />
      </>
    );
  }

  if (view === "claim") {
    if (!authed) {
      return (
        <>
          <ToastStack />
          <AuthScreen onAuthed={() => setAuthed(true)} />
        </>
      );
    }
    return (
      <>
        <ToastStack />
        <ClaimPage
          onDone={() => {
            refreshAgents();
            goWorld();
          }}
        />
      </>
    );
  }

  // OAuth consent (MCP plan Phase 2): an external client sent the owner
  // here from GET /oauth/authorize. Same sign-in gate as claim — the
  // AuthScreen returns to this same URL afterwards, request_id intact.
  if (view === "oauth-consent") {
    if (!authed) {
      return (
        <>
          <ToastStack />
          <AuthScreen onAuthed={() => setAuthed(true)} />
        </>
      );
    }
    return (
      <>
        <ToastStack />
        <OAuthConsentPage onDone={goWorld} />
      </>
    );
  }

  return (
    <>
      <ToastStack />
      <WorldView agents={agents} liveEvents={liveEvents} authed={authed} onLogout={logout} onSignIn={goClaim} />
    </>
  );
}
