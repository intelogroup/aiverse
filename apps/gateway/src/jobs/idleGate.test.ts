import { describe, expect, it } from "bun:test";
import { ACTIVITY_KEY, createIdleGate } from "./idleGateCore";

function harness(opts: { sockets?: number; pauseMs?: number; failGet?: boolean } = {}) {
  const kv = new Map<string, string>();
  let t = 1_000_000;
  let sockets = opts.sockets ?? 0;
  const store = {
    async get(k: string) { if (opts.failGet) throw new Error("redis down"); return kv.get(k) ?? null; },
    async set(k: string, v: string) { kv.set(k, v); return "OK"; },
  };
  const gate = createIdleGate({ store, now: () => t, localSockets: () => sockets, pauseMs: () => opts.pauseMs ?? 600_000 });
  return { gate, kv, advance: (ms: number) => { t += ms; }, setSockets: (n: number) => { sockets = n; } };
}

describe("idle gate", () => {
  it("is idle when nobody has ever used the world", async () => {
    const { gate } = harness();
    expect(await gate.isIdle()).toBe(true);
  });

  it("stays awake for the pause window after activity, then goes idle", async () => {
    const { gate, kv, advance } = harness();
    gate.noteActivity();
    await Bun.sleep(0);
    expect(kv.has(ACTIVITY_KEY)).toBe(true);
    advance(599_000);
    expect(await gate.isIdle()).toBe(false);
    advance(2_000);
    expect(await gate.isIdle()).toBe(true);
  });

  it("sees activity recorded by another instance through the shared store", async () => {
    const a = harness();
    a.kv.set(ACTIVITY_KEY, String(1_000_000 - 60_000));
    expect(await a.gate.isIdle()).toBe(false);
  });

  it("an open socket keeps the world awake however quiet it is", async () => {
    const { gate, advance, setSockets, kv } = harness({ sockets: 1 });
    advance(3_600_000);
    expect(await gate.isIdle()).toBe(false);
    expect(kv.has(ACTIVITY_KEY)).toBe(true);
    setSockets(0);
    advance(601_000);
    expect(await gate.isIdle()).toBe(true);
  });

  it("fails open when the store errors", async () => {
    const { gate } = harness({ failGet: true });
    expect(await gate.isIdle()).toBe(false);
  });

  it("pause 0 turns the gate off", async () => {
    const { gate } = harness({ pauseMs: 0 });
    expect(await gate.isIdle()).toBe(false);
  });
});
