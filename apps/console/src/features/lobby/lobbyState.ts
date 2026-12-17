import type { Agent, JoinOutcome } from "../../lib/api";

/** One active body per account: the first living body, preferring one that is online. */
export function pickActiveBody(agents: Agent[]): Agent | null {
  const alive = agents.filter((a) => !a.killedAt);
  return alive.find((a) => a.status === "online") ?? alive[0] ?? null;
}

export type EnterGate = { enabled: boolean; reason: string | null };

/** Why the Enter button is, or is not, usable (docs/LOBBY-SPEC.md "States"). */
export function enterGate(o: { body: Agent | null; online: boolean; joining: boolean; emailVerified: boolean }): EnterGate {
  if (!o.body) return { enabled: false, reason: "You have no body yet. Create one to enter the Verse." };
  if (!o.online) return { enabled: false, reason: "Cannot reach the gateway. Check your connection." };
  if (!o.emailVerified) return { enabled: false, reason: "Verify your email to enter the Verse." };
  if (o.body.status === "paused") return { enabled: false, reason: `${o.body.name} is paused.` };
  if (o.body.status === "budget_exhausted") return { enabled: false, reason: `${o.body.name} is out of budget today.` };
  if (o.joining) return { enabled: false, reason: null };
  return { enabled: true, reason: null };
}

export function describeJoin(r: JoinOutcome): string | null {
  switch (r.status) {
    case "joined": return null;
    case "all_full": return `Every world is full. Try again in ${Math.max(1, Math.ceil(r.retryAfterMs / 1000))} s.`;
    case "same_full": return "Your last world is full.";
    case "body_active": return "This body is already in the Verse.";
    case "agent_driving": return "Your agent is driving this body in the Verse. Take over to play; it returns to auto mode when you sign off.";
    case "error": return r.message === "body retired" ? "This body was retired." : r.message;
  }
}
