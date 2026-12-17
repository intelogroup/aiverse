import { useState, type ReactNode } from "react";
import { api, describeError, type Agent } from "../../lib/api";
import { pushToast } from "../../lib/toast";
import { queryClient, queryKeys } from "../../lib/queryClient";
import { AutonomyField, BodyField, InventoryPanel, InvitationsPanel, MemoryPanel, ReceiptsPanel, VisitControls } from "./agentPanels";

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
              {!a.killedAt && (
                <div className="agent-lifecycle">
                  <AutonomyField agent={a} />
                  <BodyField agent={a} />
                  <Section title="Verse inventory"><InventoryPanel agentId={a.id} /></Section>
                  <Section title="Cabin invitations"><InvitationsPanel agentId={a.id} /></Section>
                  <Section title="Verse memory"><MemoryPanel agentId={a.id} /></Section>
                  <VisitControls agent={a} />
                  <ReceiptsPanel agentId={a.id} />
                </div>
              )}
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

/** A collapsed section: its panel mounts, and so loads, only while it is open. */
function Section({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{title}</summary>
      {open ? children : null}
    </details>
  );
}
