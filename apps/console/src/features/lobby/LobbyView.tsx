import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { api, getOwnerEmail, type Agent, type ConsoleEvent, type JoinOutcome, type OwnerProgress, type ShardCard } from "../../lib/api";
import { describeJoin, enterGate, pickActiveBody } from "./lobbyState";

interface Props {
  agents: Agent[];
  platform: string;
  appVersion: string;
  emailVerified?: boolean;
  onEnter: (joined: JoinOutcome, agentId: string) => void;
  onMap: () => void;
  onLogout: () => void;
}

const HeroBody = lazy(() => import("./LobbyHeroBody"));

export function LobbyView({ agents, platform, appVersion, emailVerified = true, onEnter, onMap, onLogout }: Props) {
  const body = pickActiveBody(agents);
  const [joining, setJoining] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [canTakeOver, setCanTakeOver] = useState(false);
  const inFlight = useRef(false);
  const online = typeof navigator === "undefined" ? true : navigator.onLine;
  const gate = enterGate({ body, online, joining, emailVerified });
  const who = getOwnerEmail() ?? "Player";
  // Best-effort extras: a failed read just leaves the chip or the cards out, it never blocks Enter.
  const [progress, setProgress] = useState<OwnerProgress | null>(null);
  const [shards, setShards] = useState<ShardCard[] | null>(null);
  const [events, setEvents] = useState<ConsoleEvent[]>([]);
  const [bellOpen, setBellOpen] = useState(false);
  useEffect(() => {
    let live = true;
    api.listConsoleEvents({ unresolved: true }).then((r) => live && setEvents(r.events)).catch(() => {});
    api.ownerProgress().then((p) => live && setProgress(p)).catch(() => {});
    api.shards().then((r) => live && setShards(r.shards)).catch(() => {});
    return () => { live = false; };
  }, []);

  async function dismiss(id: string) {
    try {
      await api.resolveConsoleEvent(id);
      setEvents((list) => list.filter((e) => e.id !== id));
    } catch {
      setMessage("Could not clear that notification. Try again.");
    }
  }

  async function enter(takeover = false) {
    if (!body || inFlight.current) return;
    inFlight.current = true;
    setJoining(true);
    setMessage(null);
    setCanTakeOver(false);
    try {
      const r = await api.joinShard(body.id, takeover);
      if (r.status === "joined") onEnter(r, body.id);
      else { setMessage(describeJoin(r)); setCanTakeOver(r.status === "agent_driving"); }
    } catch {
      setMessage("Cannot reach the gateway. Try again.");
    } finally {
      inFlight.current = false;
      setJoining(false);
    }
  }

  return (
    <div className="lobby" data-testid="lobby">
      <nav className="lobby-rail" aria-label="Lobby">
        <strong className="lobby-logo">Aiverse</strong>
        <button type="button" className="lobby-nav" aria-current="page">Home</button>
        <button type="button" className="lobby-nav" onClick={onMap}>Map</button>
      </nav>
      <main className="lobby-main">
        <header className="lobby-top">
          {progress && (
            <span className="lobby-chip" data-testid="lobby-credits" title={`${progress.xp} / ${progress.nextLevelXp} XP`}>
              {progress.credits} credits · Lv {progress.level}
            </span>
          )}
          <button type="button" className="lobby-chip lobby-bell" data-testid="lobby-bell" aria-expanded={bellOpen}
            aria-label={`Notifications, ${events.length} unread`} onClick={() => setBellOpen((o) => !o)}>
            Alerts{events.length > 0 ? ` (${events.length})` : ""}
          </button>
          {bellOpen && (
            <ul className="lobby-notes" data-testid="lobby-notes" aria-label="Notifications">
              {events.length === 0 ? <li>Nothing new.</li> : events.map((e) => (
                <li key={e.id} data-testid="lobby-note">
                  <span>{e.summary}</span>
                  <button type="button" className="lobby-link" onClick={() => dismiss(e.id)}>Clear</button>
                </li>
              ))}
            </ul>
          )}
          <span className="lobby-avatar" aria-hidden="true">{who.charAt(0).toUpperCase()}</span>
          <span className="lobby-chip" data-testid="lobby-account">{who}</span>
          <button type="button" className="lobby-link" onClick={onLogout}>Sign out</button>
        </header>
        <section className="lobby-hero" aria-labelledby="lobby-welcome">
          {body && <Suspense fallback={null}><HeroBody bodyId={body.body} /></Suspense>}
          <h1 id="lobby-welcome">Welcome, <span className="lobby-title-accent">{who}</span></h1>
          {body ? (
            <p className="lobby-body" data-testid="lobby-body">Your body: <b>{body.name}</b> ({body.status.replace("_", " ")})</p>
          ) : (
            <p className="lobby-body" data-testid="lobby-body">No body yet.</p>
          )}
          <button type="button" className="lobby-enter" disabled={!gate.enabled} onClick={() => enter()}>
            <span aria-hidden="true" className="lobby-play">&#9654;</span>{joining ? "Joining…" : "Enter the Verse"}
          </button>
          {(gate.reason || message) && <p role="status" className="lobby-note">{message ?? gate.reason}</p>}
          {canTakeOver && <button type="button" className="lobby-enter" disabled={joining} onClick={() => enter(true)}>Take over</button>}
        </section>
        <section className="lobby-shards" aria-label="Where to go" data-testid="lobby-shards">
          <h2>Where to go</h2>
          <ul className="lobby-cards">
            <li className="lobby-card lobby-card-map">
              <b>Map</b>
              <span>See the whole Verse</span>
              <button type="button" className="lobby-link" onClick={onMap}>Open map</button>
            </li>
            {(shards ?? []).map((sh) => (
              <li key={sh.id} className="lobby-card" data-testid="lobby-shard">
                <b>{sh.id}</b>
                <span>{sh.population} / {sh.softCap} players</span>
                <progress className="lobby-fill" value={sh.population} max={sh.hardCap} aria-label={`${sh.id} fill`} />
                <span className={sh.open ? "lobby-open" : "lobby-closed"}>{sh.open ? "Open" : "Full"}</span>
              </li>
            ))}
          </ul>
          {!(shards && shards.length > 0) && <p className="lobby-note" data-testid="lobby-world-card">The Verse: one world.</p>}
        </section>
      </main>
      <footer className="lobby-foot">Desktop {appVersion} · {platform}</footer>
    </div>
  );
}
