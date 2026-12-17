import { describe, expect, test } from "vitest";
import { createShardSeat, type SeatSocket, type SeatState } from "./shardSeat";
import type { JoinOutcome } from "./api";

class FakeSock implements SeatSocket {
  sent: string[] = []; closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  readonly url: string;
  constructor(url: string) { this.url = url; }
  send(d: string) { this.sent.push(d); }
  close() { this.closed = true; }
  welcome() { this.onmessage?.({ data: JSON.stringify({ type: "welcome", shardId: "s", agentId: "a" }) }); }
}
const joined = (t: string): JoinOutcome => ({ status: "joined", shardId: "s", wsUrl: `ws://x/${t}`, ticket: t, rejoined: false });

function rig(joins: JoinOutcome[]) {
  const socks: FakeSock[] = [], states: SeatState[] = [], timers: (() => void)[] = [];
  let joinCalls = 0;
  const seat = createShardSeat({
    agentId: "a",
    join: async () => joins[Math.min(joinCalls++, joins.length - 1)]!,
    connect: (u) => { const s = new FakeSock(u); socks.push(s); return s; },
    onState: (s) => states.push(s),
    setTimer: (fn) => { timers.push(fn); return timers.length; },
    clearTimer: () => {},
  });
  const tick = async () => { timers.shift()?.(); await Promise.resolve(); await Promise.resolve(); };
  return { seat, socks, states, tick, joinCalls: () => joinCalls };
}

describe("shard seat", () => {
  test("sends hello with the lobby's ticket and reports seated on welcome", () => {
    const r = rig([]);
    r.seat.start(joined("t1"));
    r.socks[0]!.onopen!();
    expect(JSON.parse(r.socks[0]!.sent[0]!)).toEqual({ type: "hello", ticket: "t1" });
    r.socks[0]!.welcome();
    expect(r.states).toEqual(["connecting", "seated"]);
  });

  test("a dropped socket asks for a fresh ticket and reconnects", async () => {
    const r = rig([joined("t2")]);
    r.seat.start(joined("t1"));
    r.socks[0]!.welcome();
    r.socks[0]!.onclose!({ code: 1006 });
    expect(r.states.at(-1)).toBe("reconnecting");
    await r.tick();
    expect(r.joinCalls()).toBe(1);
    expect(r.socks[1]!.url).toBe("ws://x/t2");
    r.socks[1]!.onopen!();
    expect(JSON.parse(r.socks[1]!.sent[0]!).ticket).toBe("t2");
  });

  test("a full world keeps retrying until it joins", async () => {
    const r = rig([{ status: "all_full", retryAfterMs: 5000 }, joined("t3")]);
    r.seat.start();
    await Promise.resolve(); await Promise.resolve();
    expect(r.states.at(-1)).toBe("reconnecting");
    await r.tick();
    expect(r.socks[0]!.url).toBe("ws://x/t3");
  });

  test("4410 means another session took the seat: no reconnect", () => {
    const r = rig([joined("t2")]);
    r.seat.start(joined("t1"));
    r.socks[0]!.welcome();
    r.socks[0]!.onclose!({ code: 4410 });
    expect(r.states.at(-1)).toBe("replaced");
    expect(r.joinCalls()).toBe(0);
  });

  test("body_active from the gateway ends the seat as unavailable", async () => {
    const r = rig([{ status: "body_active", activeAgentId: "other" }]);
    r.seat.start();
    await Promise.resolve(); await Promise.resolve();
    expect(r.states.at(-1)).toBe("unavailable");
  });

  test("stop closes the socket and cancels a pending retry", async () => {
    const r = rig([joined("t2")]);
    r.seat.start(joined("t1"));
    r.socks[0]!.onclose!({ code: 1006 });
    r.seat.stop();
    await r.tick();
    expect(r.socks).toHaveLength(1);
    expect(r.states.at(-1)).toBe("stopped");
  });

  test("stop closes a live socket without reconnecting", () => {
    const r = rig([]);
    r.seat.start(joined("t1"));
    r.socks[0]!.welcome();
    r.seat.stop();
    expect(r.socks[0]!.closed).toBe(true);
    r.socks[0]!.onclose?.({ code: 1000 });
    expect(r.joinCalls()).toBe(0);
  });
});
