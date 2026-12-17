import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LobbyView } from "./LobbyView";
import { api, type Agent } from "../../lib/api";
import { describeJoin, enterGate, pickActiveBody } from "./lobbyState";

const agent = (o: Partial<Agent> = {}): Agent => ({ id: "a1", name: "Nova", agentCard: { capabilities: [] }, status: "online", ...o });
const props = { platform: "darwin", appVersion: "0.1.0", onEnter: vi.fn(), onMap: vi.fn(), onLogout: vi.fn() };

afterEach(() => { cleanup(); vi.restoreAllMocks(); props.onEnter.mockReset(); });

describe("lobbyState", () => {
  it("picks online living body, skips killed", () => {
    const list = [agent({ id: "k", killedAt: "x" }), agent({ id: "b", status: "away" }), agent({ id: "c" })];
    expect(pickActiveBody(list)?.id).toBe("c");
    expect(pickActiveBody([agent({ killedAt: "x" })])).toBeNull();
  });
  it("gates enter by state", () => {
    const ok = { body: agent(), online: true, joining: false, emailVerified: true };
    expect(enterGate(ok).enabled).toBe(true);
    expect(enterGate({ ...ok, body: null }).reason).toMatch(/no body/i);
    expect(enterGate({ ...ok, online: false }).enabled).toBe(false);
    expect(enterGate({ ...ok, emailVerified: false }).enabled).toBe(false);
    expect(enterGate({ ...ok, body: agent({ status: "paused" }) }).enabled).toBe(false);
    expect(enterGate({ ...ok, joining: true }).enabled).toBe(false);
  });
  it("describes join failures", () => {
    expect(describeJoin({ status: "all_full", retryAfterMs: 5000 })).toMatch(/5 s/);
    expect(describeJoin({ status: "error", message: "body retired" })).toMatch(/retired/);
    expect(describeJoin({ status: "joined", shardId: "s", wsUrl: "w", ticket: "t", rejoined: false })).toBeNull();
  });
});

describe("LobbyView", () => {
  it("disables Enter with a reason when there is no body", () => {
    render(<LobbyView {...props} agents={[]} />);
    expect((screen.getByRole("button", { name: "Enter the Verse" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("status").textContent).toMatch(/no body/i);
  });
  it("joins once on a double click and enters", async () => {
    let resolve!: (v: any) => void;
    const join = vi.spyOn(api, "joinShard").mockReturnValue(new Promise((r) => { resolve = r; }));
    render(<LobbyView {...props} agents={[agent()]} />);
    const btn = screen.getByRole("button", { name: "Enter the Verse" });
    fireEvent.click(btn); fireEvent.click(btn);
    expect(join).toHaveBeenCalledTimes(1);
    expect(join).toHaveBeenCalledWith("a1");
    resolve({ status: "joined", shardId: "s", wsUrl: "w", ticket: "t", rejoined: false });
    await waitFor(() => expect(props.onEnter).toHaveBeenCalled());
  });
  it("shows all_full without entering and re-enables the button", async () => {
    vi.spyOn(api, "joinShard").mockResolvedValue({ status: "all_full", retryAfterMs: 3000 });
    render(<LobbyView {...props} agents={[agent()]} />);
    fireEvent.click(screen.getByRole("button", { name: "Enter the Verse" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/full/i));
    expect(props.onEnter).not.toHaveBeenCalled();
    expect((screen.getByRole("button", { name: "Enter the Verse" }) as HTMLButtonElement).disabled).toBe(false);
  });
});
