import type { JoinOutcome } from "./api";

type Joined = Extract<JoinOutcome, { status: "joined" }>;
export type SeatState = "connecting" | "seated" | "reconnecting" | "replaced" | "unavailable" | "stopped";

export interface SeatSocket {
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onclose: ((e: { code: number }) => void) | null;
}

export interface SeatDeps {
  agentId: string;
  /** POST /shards/join. Called again after every dropped socket: a ticket is single use. */
  join: (agentId: string) => Promise<JoinOutcome>;
  connect: (url: string) => SeatSocket;
  onState: (s: SeatState) => void;
  /** Delay before reconnect attempt n (0-based), ms. */
  delayMs?: (attempt: number) => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

const CLOSE_REPLACED = 4410; // another session of this body took the seat: do not fight it

/**
 * Holds the player's seat on a shard (docs/SHARD-DESIGN.md): opens /shard/ws with the join ticket, sends hello, and on any
 * drop asks the gateway for a fresh ticket and tries again, until stop(). The shard keeps the seat 45 s, so a short drop rejoins the same world.
 */
export function createShardSeat(d: SeatDeps) {
  const delay = d.delayMs ?? ((n) => Math.min(15000, 1000 * 2 ** n));
  const setT = d.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearT = d.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  let stopped = false;
  let attempt = 0;
  let sock: SeatSocket | null = null;
  let timer: unknown = null;
  const emit = (s: SeatState) => { if (!stopped || s === "stopped") d.onState(s); };

  function retry() {
    if (stopped) return;
    emit("reconnecting");
    timer = setT(() => { timer = null; void rejoin(); }, delay(attempt++));
  }

  function open(j: Joined) {
    const s = d.connect(j.wsUrl);
    sock = s;
    s.onopen = () => s.send(JSON.stringify({ type: "hello", ticket: j.ticket }));
    s.onmessage = (e) => {
      if (typeof e.data !== "string") return;
      let m: { type?: string } | null = null;
      try { m = JSON.parse(e.data); } catch { return; }
      if (m?.type === "welcome") { attempt = 0; emit("seated"); }
    };
    s.onclose = (e) => {
      if (sock !== s) return;
      sock = null;
      if (stopped) return;
      if (e.code === CLOSE_REPLACED) { stopped = true; d.onState("replaced"); return; }
      retry();
    };
  }

  async function rejoin() {
    if (stopped) return;
    let r: JoinOutcome;
    try { r = await d.join(d.agentId); } catch { return retry(); }
    if (stopped) return;
    if (r.status === "joined") return open(r);
    if (r.status === "body_active") { stopped = true; d.onState("unavailable"); return; }
    retry(); // all_full, same_full, error: the world may free up
  }

  return {
    /** Start from the join the lobby already made (its ticket is fresh), or from a new join when omitted. */
    start(initial?: JoinOutcome) {
      stopped = false;
      attempt = 0;
      emit("connecting");
      if (initial?.status === "joined") open(initial);
      else void rejoin();
    },
    stop() {
      if (stopped && !sock && timer === null) return;
      stopped = true;
      if (timer !== null) { clearT(timer); timer = null; }
      const s = sock; sock = null;
      try { s?.close(); } catch { /* gone */ }
      d.onState("stopped");
    },
  };
}

export function browserSeatSocket(url: string): SeatSocket {
  return new WebSocket(url) as unknown as SeatSocket;
}
