import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { renderHook } from "@testing-library/react";
import { RemoteBodies } from "./remoteFrames";
import { useWorldStream, RECONNECT_GRACE_MS } from "./useWorldStream";

class FakeWs {
  static all: FakeWs[] = [];
  onopen: (() => void) | null = null; onclose: (() => void) | null = null; onmessage: ((e: { data: string }) => void) | null = null;
  url: string;
  constructor(url: string) { this.url = url; FakeWs.all.push(this); }
  send() {} close() { this.onclose?.(); }
}

describe("useWorldStream reconnect", () => {
  beforeEach(() => { vi.useFakeTimers(); FakeWs.all = []; vi.stubGlobal("WebSocket", FakeWs); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("keeps figures through a short reconnect and clears them after the grace period", () => {
    const bodies = new RemoteBodies();
    const clear = vi.spyOn(bodies, "clear");
    renderHook(() => useWorldStream(true, bodies));
    FakeWs.all[0].onopen?.();
    FakeWs.all[0].onclose?.();
    expect(clear).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000); // backoff reconnect
    expect(FakeWs.all.length).toBe(2);
    FakeWs.all[1].onopen?.();
    vi.advanceTimersByTime(RECONNECT_GRACE_MS + 100);
    expect(clear).not.toHaveBeenCalled(); // reconnected in time: nothing dropped

    FakeWs.all[1].onclose?.();
    vi.advanceTimersByTime(RECONNECT_GRACE_MS + 100);
    expect(clear).toHaveBeenCalledTimes(1); // gone for good: no frozen ghosts
  });
});
