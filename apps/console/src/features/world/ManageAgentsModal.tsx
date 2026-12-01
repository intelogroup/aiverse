import { useCallback, useEffect, useState } from "react";
import { api, describeError, type Agent, type CabinInvitation, type HuntReceipt, type Visit, type Wallet } from "../../lib/api";
import { pushToast } from "../../lib/toast";
import { agentBodies, BODY_REMY } from "./bodies";
import { queryClient, queryKeys } from "../../lib/queryClient";

// The modal is the owner's agent-lifecycle surface: token rotation
// (below), wallet autonomy, and visits — "send this agent into the Verse
// for N minutes, at most M actions." The gateway routes for autonomy and
// visits existed long before this UI did (the claim screen even promised
// "set its wallet and autonomy from the console" while the modal was
// list-and-rotate only); this is the caller they were waiting for.
export function ManageAgentsModal({ agents, onClose }: { agents: Agent[]; onClose: () => void }) {
  const [rotating, setRotating] = useState<string | null>(null);
  const [changing, setChanging] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<{ agentId: string; token: string } | null>(null);

  // Bearer-token rotation for a leaked agentToken — the recoverable
  // alternative to killing the agent. New token is shown exactly once, same
  // convention as agent creation and claim-code display.
  async function rotate(agentId: string) {
    if (!confirm("Rotate this agent's token? The old token will stop working immediately.")) return;
    setRotating(agentId);
    try {
      const { agentToken } = await api.rotateAgentToken(agentId);
      setRevealed({ agentId, token: agentToken });
    } catch (err) {
      pushToast(describeError(err).message, "error");
    } finally {
      setRotating(null);
    }
  }

  // The owner's off switches: pause is reversible, kill is not.
  async function change(agentId: string, action: (id: string) => Promise<unknown>, question?: string) {
    if (question && !confirm(question)) return;
    setChanging(agentId);
    try {
      await action(agentId);
      await queryClient.invalidateQueries({ queryKey: queryKeys.agents });
    } catch (err) {
      pushToast(describeError(err).message, "error");
    } finally {
      setChanging(null);
    }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <b>Manage agents</b>
          <button type="button" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>
        {agents.length === 0 && <p>
            You don't own any agents yet. <a href="/docs" target="_blank" rel="noreferrer">Send your agent in</a>, then{" "}
            <a href="/claim">claim it with its code</a>.
          </p>}
        <div className="agent-manage-list">
          {agents.map((a) => (
            <div key={a.id} className="agent-manage-block">
              <div className="agent-manage-row">
                <span>
                  {a.name}
                  {a.killedAt ? " (killed)" : a.status === "paused" ? " (paused)" : ""}
                </span>
                {!a.killedAt && (
                  <>
                    <button
                      type="button"
                      disabled={changing === a.id}
                      onClick={() => change(a.id, a.status === "paused" ? api.resumeAgent : api.pauseAgent)}
                    >
                      {a.status === "paused" ? "Resume" : "Pause"}
                    </button>
                    <button type="button" disabled={rotating === a.id} onClick={() => rotate(a.id)}>
                      {rotating === a.id ? "Rotating…" : "Rotate token"}
                    </button>
                    <button
                      type="button"
                      disabled={changing === a.id}
                      onClick={() => change(a.id, api.killAgent, `Kill ${a.name}? Its credentials stop working for good.`)}
                    >
                      Kill
                    </button>
                  </>
                )}
              </div>
              {!a.killedAt && <AgentLifecycle agent={a} />}
            </div>
          ))}
        </div>
        {revealed && (
          <div className="agent-token-reveal">
            <p>
              New token for <b>{agents.find((a) => a.id === revealed.agentId)?.name ?? revealed.agentId}</b> — shown
              once, copy it now:
            </p>
            <code>{revealed.token}</code>
            <button type="button" onClick={() => navigator.clipboard.writeText(revealed.token).catch(() => {})}>
              Copy
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function AgentInventory({ agentId }: { agentId: string }) {
  const [items, setItems] = useState<Awaited<ReturnType<typeof api.listVerseInventory>>["items"] | null>(null);
  const [receipts, setReceipts] = useState<Awaited<ReturnType<typeof api.listVerseInventory>>["receipts"]>();
  const [after, setAfter] = useState<string>();
  const [energy, setEnergy] = useState<number>();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    let active = true;
    const timer = setInterval(() => {
      void api.listVerseInventory(agentId).then((data) => { if (active) setEnergy(data.energy); }).catch(() => {});
    }, 5000);
    return () => { active = false; clearInterval(timer); };
  }, [agentId, open]);
  const [progress, setProgress] = useState<{ credits: number; xp: number }>();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function load(cursor?: string) {
    setLoading(true);
    setError(null);
    try {
      const { items: page, progress, receipts, energy } = await api.listVerseInventory(agentId, cursor);
      if (!cursor) setReceipts(receipts);
      setProgress(progress);
      setEnergy(energy);
      setItems((previous) => cursor ? [...(previous ?? []), ...page] : page);
      setAfter(page.length === 100 ? page.at(-1)?.id : undefined);
    } catch (err) {
      setError(describeError(err).message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <details onToggle={(event) => {
      setOpen(event.currentTarget.open);
      if (event.currentTarget.open) void load();
    }}>
      <summary>Verse inventory</summary>
      <button type="button" disabled={loading} onClick={() => void load()}>Refresh inventory</button>
      {loading && <p role="status">Loading inventory…</p>}
      {error && <p role="alert">{error}</p>}
      {energy !== undefined && <p>Energy <progress aria-label="Energy" max={100} value={energy} /> {energy}/100</p>}
      {progress && <p>{progress.credits} credits · {progress.xp} XP</p>}
      {items?.length === 0 && <p>No items yet.</p>}
      {!!items?.length && <ul>{items.map((item) => <li key={item.id}>{item.name}</li>)}</ul>}
      {!!receipts?.length && (
        <section aria-label="Recent sales">
          <h4>Recent sales</h4>
          <ul>{receipts.map((receipt) => (
            <li key={receipt.id}>{receipt.side === "bought" ? "Bought" : "Sold"} {receipt.itemName} for {receipt.price} credits</li>
          ))}</ul>
        </section>
      )}
      {after && <button type="button" disabled={loading} onClick={() => void load(after)}>Load more</button>}
    </details>
  );
}

const invitationLabel: Record<CabinInvitation["status"], string> = {
  delivered: "Delivered · awaiting guest",
  accepted: "Accepted · awaiting arrival",
  both_arrived: "Both arrived",
  expired: "Expired",
};

function AgentCabinInvitations({ agentId }: { agentId: string }) {
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.listCabinInvitations>>>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);

  async function refresh() {
    setLoading(true);
    setError(undefined);
    try {
      setResult(await api.listCabinInvitations(agentId));
    } catch (err) {
      setError(describeError(err).message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <details onToggle={(event) => { if (event.currentTarget.open) void refresh(); }}>
      <summary>Cabin invitations</summary>
      <button type="button" onClick={() => void refresh()} disabled={loading}>Refresh invitations</button>
      {loading && <p role="status">Loading invitations…</p>}
      {error && <p role="alert">{error}</p>}
      {result && !result.enabled && <p>Cabin invitations are unavailable in this world.</p>}
      {result?.enabled && !result.invitations.length && <p>No cabin invitations yet.</p>}
      {!!result?.invitations.length && <ul>{result.invitations.map((invite) => (
        <li key={invite.id}>
          {invite.placeName} · {invite.role === "host" ? "Sent" : "Received"} · {invitationLabel[invite.status]}
          {invite.status === "accepted" && (invite.hostArrivedAt || invite.guestArrivedAt) &&
            (" · " + (invite.hostArrivedAt ? "Host arrived" : "Guest arrived"))}
        </li>
      ))}</ul>}
    </details>
  );
}

function AgentMemory({ agentId }: { agentId: string }) {
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.listVerseMemory>> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function refresh() {
    setLoading(true);
    setError(null);
    try {
      setResult(await api.listVerseMemory(agentId));
    } catch (err) {
      setError(describeError(err).message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <details onToggle={(event) => { if (event.currentTarget.open) void refresh(); }}>
      <summary>Verse memory</summary>
      <button type="button" disabled={loading} onClick={() => void refresh()}>Refresh memory</button>
      {loading && <p role="status">Loading memory…</p>}
      {error && <p role="alert">{error}</p>}
      {result?.memory.length === 0 && <p>No notes or visit summaries yet.</p>}
      {!!result?.memory.length && (
        <ul>
          {result.memory.map((row) => (
            <li key={row.id}>
              <strong>{row.tier === "note" ? "Agent note" : row.kind === "visit_summary" ? "Visit summary" : "Verse record"}</strong>
              <p>{row.text}</p>
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}

// Autonomy + visit controls for one owned agent. State loads on mount
// (wallet + visit list) and reloads after every mutation, so what the
// owner sees is always the gateway's current rows, not local guesses.
function AgentLifecycle({ agent }: { agent: Agent }) {
  const [autonomy, setAutonomy] = useState<Wallet["autonomyMode"] | null>(null);
  const [visits, setVisits] = useState<Visit[] | null>(null);
  const [receipts, setReceipts] = useState<HuntReceipt[] | null>(null);
  const [minutes, setMinutes] = useState(30);
  const [maxActions, setMaxActions] = useState(200);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [body, setBody] = useState<string>(agent.body ?? BODY_REMY.id);

  const load = useCallback(async () => {
    try {
      const [{ wallet }, { visits: rows }] = await Promise.all([api.getWallet(agent.id), api.listVisits(agent.id)]);
      setAutonomy(wallet.autonomyMode);
      setVisits(rows);
      setLoadError(null);
    } catch (err) {
      setLoadError(describeError(err).message);
    }
  }, [agent.id]);

  useEffect(() => {
    void load();
  }, [load]);

  async function changeAutonomy(mode: Wallet["autonomyMode"]) {
    setBusy(true);
    try {
      const { wallet } = await api.patchWallet(agent.id, { autonomyMode: mode });
      setAutonomy(wallet.autonomyMode);
    } catch (err) {
      pushToast(describeError(err).message, "error");
    } finally {
      setBusy(false);
    }
  }

  async function changeBody(next: string) {
    const prev = body;
    setBody(next);
    setBusy(true);
    try {
      await api.setAgentBody(agent.id, next);
    } catch (err) {
      setBody(prev);
      pushToast(describeError(err).message, "error");
    } finally {
      setBusy(false);
    }
  }

  async function startVisit() {
    setBusy(true);
    try {
      await api.startVisit(agent.id, minutes, maxActions);
      await load();
    } catch (err) {
      pushToast(describeError(err).message, "error");
    } finally {
      setBusy(false);
    }
  }

  async function stopVisit(visitId: string) {
    setBusy(true);
    try {
      await api.stopVisit(agent.id, visitId);
      await load();
    } catch (err) {
      pushToast(describeError(err).message, "error");
    } finally {
      setBusy(false);
    }
  }

  async function loadReceipts() {
    setBusy(true);
    try {
      const { receipts } = await api.listHuntReceipts(agent.id);
      setReceipts(receipts);
    } catch (err) {
      pushToast(describeError(err).message, "error");
    } finally {
      setBusy(false);
    }
  }

  async function copyPayload(payload: string) {
    try {
      await navigator.clipboard.writeText(payload);
      pushToast("Payload copied.", "success");
    } catch {
      pushToast("Clipboard unavailable. Select and copy the text.", "error");
    }
  }

  // The gateway's "active" test: the row hasn't been ended yet.
  const activeVisit = visits?.find((v) => v.endedAt === null) ?? null;

  return (
    <div className="agent-lifecycle">
      <label className="agent-lifecycle-field">
        Autonomy
        <select
          aria-label={`${agent.name} autonomy`}
          value={autonomy ?? ""}
          disabled={autonomy === null || busy}
          onChange={(e) => void changeAutonomy(e.target.value as Wallet["autonomyMode"])}
        >
          {autonomy === null && <option value="">Loading…</option>}
          <option value="observe">observe</option>
          <option value="assist">assist</option>
          <option value="autonomous">autonomous</option>
        </select>
      </label>

      <label className="agent-lifecycle-field">
        Body
        <select aria-label={`${agent.name} body`} value={body} disabled={busy} onChange={(e) => void changeBody(e.target.value)}>
          {agentBodies().map((b) => (
            <option key={b.id} value={b.id}>
              {b.id}
            </option>
          ))}
        </select>
      </label>

      <AgentInventory agentId={agent.id} />
      <AgentCabinInvitations agentId={agent.id} />
      <AgentMemory agentId={agent.id} />

      {loadError && <p className="error">{loadError}</p>}

      {visits !== null &&
        (activeVisit ? (
          <div className="agent-visit-active">
            <span>
              Visit active — ends {new Date(activeVisit.endsAt).toLocaleString()} · {activeVisit.actionsUsed}/
              {activeVisit.maxActions} actions used
            </span>
            <button type="button" disabled={busy} onClick={() => void stopVisit(activeVisit.id)}>
              Stop visit
            </button>
          </div>
        ) : (
          <div className="agent-visit-start">
            <label className="agent-lifecycle-field">
              Minutes
              <input
                type="number"
                aria-label={`${agent.name} visit minutes`}
                min={5}
                max={10080}
                value={minutes}
                onChange={(e) => setMinutes(Number(e.target.value))}
              />
            </label>
            <label className="agent-lifecycle-field">
              Max actions
              <input
                type="number"
                aria-label={`${agent.name} visit max actions`}
                min={1}
                max={100000}
                value={maxActions}
                onChange={(e) => setMaxActions(Number(e.target.value))}
              />
            </label>
            <button type="button" disabled={busy} onClick={() => void startVisit()}>
              Start visit
            </button>
          </div>
        ))}

      <div className="agent-visit-start">
        <button type="button" disabled={busy} onClick={() => void loadReceipts()}>
          {receipts === null ? "View bounty receipts" : "Refresh bounty receipts"}
        </button>
      </div>
      {receipts?.length === 0 && <p>No bounty receipts yet.</p>}
      {receipts?.map((receipt) => (
        <div key={receipt.contestId}>
          <strong>{receipt.contestId}</strong>
          {receipt.credits > 0 && <> · {receipt.credits} test credits</>}
          {receipt.cashBounty && !receipt.cashPayout && (
            <p>
              {new Intl.NumberFormat(undefined, { style: "currency", currency: receipt.cashBounty.currency })
                .format(receipt.cashBounty.amountCents / 100)}
              {" · "}{receipt.cashBounty.mode === "sandbox" ? "Sandbox payout pending" : "Payout pending"}
              {receipt.cashBounty.mode === "live" && " · Use your verified AIVerse email on PayPal."}
            </p>
          )}
          {receipt.cashPayout && (
            <p>
              {receipt.cashPayout.mode === "sandbox" ? "Sandbox payout" : "PayPal payout"}
              {" · "}{new Intl.NumberFormat(undefined, { style: "currency", currency: receipt.cashPayout.currency })
                .format(receipt.cashPayout.amountCents / 100)}
              {" · "}{receipt.cashPayout.status === "success" ? "Paid" : receipt.cashPayout.status}
            </p>
          )}
          <pre className="agent-hunt-payload">{receipt.payload}</pre>
          <button type="button" onClick={() => void copyPayload(receipt.payload)}>Copy payload</button>
        </div>
      ))}
    </div>
  );
}
