// Lobby state helpers: which body is selected, remembered per device.
// Per-viewer convenience only: the server never reads it.
import type { Agent } from "../../lib/api";

export const SELECTED_BODY_KEY = "aiverse.lobby.body";

export interface StorageLike {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
}

function realStorage(): StorageLike | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** Bodies a player can still use (killed is terminal). */
export function playableBodies(agents: Agent[]): Agent[] {
  return agents.filter((a) => !a.killedAt);
}

/** Stored choice if it is still playable, else the first body, else null. */
export function resolveSelectedBody(agents: Agent[], store: StorageLike | null = realStorage()): string | null {
  const bodies = playableBodies(agents);
  if (bodies.length === 0) return null;
  let stored: string | null = null;
  try {
    stored = store?.getItem(SELECTED_BODY_KEY) ?? null;
  } catch {
    stored = null;
  }
  return stored && bodies.some((b) => b.id === stored) ? stored : bodies[0].id;
}

export function saveSelectedBody(id: string, store: StorageLike | null = realStorage()): void {
  try {
    store?.setItem(SELECTED_BODY_KEY, id);
  } catch {
    /* private mode: the choice just won't persist */
  }
}
