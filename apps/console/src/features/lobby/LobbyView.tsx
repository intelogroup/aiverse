import { useRef, useState } from "react";
import { api, getOwnerEmail, type Agent } from "../../lib/api";
import { describeJoin, enterGate, pickActiveBody } from "./lobbyState";

interface Props {
  agents: Agent[];
  platform: string;
  appVersion: string;
  emailVerified?: boolean;
  onEnter: () => void;
  onMap: () => void;
  onLogout: () => void;
}

export function LobbyView({ agents, platform, appVersion, emailVerified = true, onEnter, onMap, onLogout }: Props) {
  const body = pickActiveBody(agents);
  const [joining, setJoining] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const inFlight = useRef(false);
  const online = typeof navigator === "undefined" ? true : navigator.onLine;
  const gate = enterGate({ body, online, joining, emailVerified });
  const who = getOwnerEmail() ?? "Player";

  async function enter() {
    if (!body || inFlight.current) return;
    inFlight.current = true;
    setJoining(true);
    setMessage(null);
    try {
      const r = await api.joinShard(body.id);
      if (r.status === "joined") onEnter();
      else setMessage(describeJoin(r));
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
          <span className="lobby-chip" data-testid="lobby-account">{who}</span>
          <button type="button" className="lobby-link" onClick={onLogout}>Sign out</button>
        </header>
        <section className="lobby-hero" aria-labelledby="lobby-welcome">
          <h1 id="lobby-welcome">Welcome, {who}</h1>
          {body ? (
            <p className="lobby-body" data-testid="lobby-body">Your body: <b>{body.name}</b> ({body.status.replace("_", " ")})</p>
          ) : (
            <p className="lobby-body" data-testid="lobby-body">No body yet.</p>
          )}
          <button type="button" className="lobby-enter" disabled={!gate.enabled} onClick={enter}>
            {joining ? "Joining…" : "Enter the Verse"}
          </button>
          {(gate.reason || message) && <p role="status" className="lobby-note">{message ?? gate.reason}</p>}
        </section>
      </main>
      <footer className="lobby-foot">Desktop {appVersion} · {platform}</footer>
    </div>
  );
}
