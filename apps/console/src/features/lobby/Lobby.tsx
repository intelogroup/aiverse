import { useState, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { queryKeys } from "../../lib/queryClient";
import { api, describeError, type Agent } from "../../lib/api";
import { pushToast } from "../../lib/toast";
import { comfortStore, type ComfortSettings } from "../world/comfort";
import { playableBodies, resolveSelectedBody, saveSelectedBody } from "./lobbyState";
import "./lobby.css";

type Tab = "play" | "bodies" | "settings";
const TABS: { id: Tab; label: string }[] = [
  { id: "play", label: "Play" },
  { id: "bodies", label: "Bodies" },
  { id: "settings", label: "Settings" },
];

const VOLUMES: { key: keyof Pick<ComfortSettings, "masterVolume" | "musicVolume" | "windVolume" | "paVolume">; label: string }[] = [
  { key: "masterVolume", label: "Master volume" },
  { key: "musicVolume", label: "Music volume" },
  { key: "windVolume", label: "Wind volume" },
  { key: "paVolume", label: "Announcements volume" },
];

/**
 * The desktop lobby: after sign-in, before the world. Pick a body, see the
 * account's credits and XP, set volumes. Play hands the chosen body to the
 * parent; shard join (J1-J5) is not built yet, so Play only opens the world.
 */
export function Lobby({
  agents,
  onPlay,
  onCreated,
  onLogout,
}: {
  agents: Agent[];
  onPlay: (agentId: string) => void;
  /** Called with the new body's id so the parent can refetch the list. */
  onCreated: (agentId: string) => void;
  onLogout: () => void;
}) {
  const bodies = playableBodies(agents);
  const [tab, setTab] = useState<Tab>("play");
  const [picked, setPicked] = useState<string | null>(null);
  const selectedId = picked && bodies.some((b) => b.id === picked) ? picked : resolveSelectedBody(agents);
  const selected = bodies.find((b) => b.id === selectedId) ?? null;

  function select(id: string) {
    setPicked(id);
    saveSelectedBody(id);
  }

  return (
    <div className="lobby">
      <header className="lobby-top">
        <h1>AIverse</h1>
        <div role="tablist" className="lobby-tabs">
          {TABS.map((t) => (
            <button
              key={t.id}
              role="tab"
              aria-selected={tab === t.id}
              className={tab === t.id ? "active" : ""}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>
      </header>

      {tab === "play" && (
        <PlayTab
          body={selected}
          onPlay={(id) => {
            saveSelectedBody(id);
            onPlay(id);
          }} onFirstBody={(id) => {
            select(id);
            onCreated(id);
          }}
        />
      )}
      {tab === "bodies" && (
        <BodiesTab
          bodies={bodies}
          selectedId={selectedId}
          onSelect={select}
          onCreated={(id) => {
            select(id);
            onCreated(id);
          }}
        />
      )}
      {tab === "settings" && <SettingsTab onLogout={onLogout} />}
    </div>
  );
}

function PlayTab({ body, onPlay, onFirstBody }: { body: Agent | null; onPlay: (id: string) => void; onFirstBody: (id: string) => void }) {
  // Progress belongs to the account, so any owned body reads the same numbers.
  // No polling: the lobby only needs a snapshot (the world HUD polls on its own).
  const inventory = useQuery({
    queryKey: queryKeys.inventory(body?.id ?? ""),
    queryFn: () => api.listVerseInventory(body!.id),
    enabled: !!body,
  });
  const progress = inventory.data?.progress;
  if (!body) {
    return (
      <main className="lobby-stage">
        <h2>Create your first body</h2>
        <CreateBodyForm onCreated={onFirstBody} />
        <button className="lobby-play" disabled>
          Play
        </button>
      </main>
    );
  }
  return (
    <main className="lobby-stage">
      <div className="lobby-card">
        <div className="lobby-avatar" aria-hidden>
          {body.name.slice(0, 2).toUpperCase()}
        </div>
        <h2>{body.name}</h2>
        <p className="lobby-status">{body.status}</p>
        {progress && (
          <p className="lobby-progress">
            <span>{progress.credits} credits</span> · <span>{progress.xp} XP</span>
          </p>
        )}
      </div>
      <button className="lobby-play" onClick={() => onPlay(body.id)}>
        Play
      </button>
    </main>
  );
}

function BodiesTab({
  bodies,
  selectedId,
  onSelect,
  onCreated,
}: {
  bodies: Agent[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onCreated: (id: string) => void;
}) {
  return (
    <main className="lobby-panel">
      <ul className="lobby-bodies">
        {bodies.map((b) => (
          <li key={b.id} className={b.id === selectedId ? "selected" : ""}>
            <span>{b.name}</span>
            <button aria-label={`Select ${b.name}`} aria-pressed={b.id === selectedId} onClick={() => onSelect(b.id)}>
              {b.id === selectedId ? "Selected" : "Select"}
            </button>
          </li>
        ))}
      </ul>
      <CreateBodyForm onCreated={onCreated} />
    </main>
  );
}

function CreateBodyForm({ onCreated }: { onCreated: (id: string) => void }) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError("Give your body a name.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { agent } = await api.createAgent(trimmed, []);
      setName("");
      pushToast(`${agent.name} is ready.`, "success");
      onCreated(agent.id);
    } catch (err) {
      setError(describeError(err).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="lobby-create" onSubmit={submit}>
      <label>
        Body name
        <input value={name} onChange={(e) => setName(e.target.value)} maxLength={64} />
      </label>
      <button type="submit" disabled={busy}>
        Create body
      </button>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}

function SettingsTab({ onLogout }: { onLogout: () => void }) {
  const comfort = useSyncExternalStore(comfortStore.subscribe, comfortStore.getSnapshot);
  return (
    <main className="lobby-panel">
      <h2>Sound</h2>
      {VOLUMES.map(({ key, label }) => (
        <label key={key} className="lobby-slider">
          {label}
          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={comfort[key]}
            onChange={(e) => comfortStore.set({ [key]: Number(e.target.value) })}
          />
        </label>
      ))}
      <h2>Account</h2>
      <button onClick={onLogout}>Sign out</button>
    </main>
  );
}
