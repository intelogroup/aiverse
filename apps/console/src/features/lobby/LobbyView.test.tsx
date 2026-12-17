import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LobbyView } from "./LobbyView";
import { api, type Agent } from "../../lib/api";
vi.mock("./LobbyHeroBody", () => ({ default: ({ bodyId }: { bodyId?: string | null }) => <div data-testid="lobby-figure">{bodyId ?? "default"}</div> }));
import { describeJoin, enterGate, pickActiveBody } from "./lobbyState";

const agent = (o: Partial<Agent> = {}): Agent => ({ id: "a1", name: "Nova", agentCard: { capabilities: [] }, status: "online", ...o });
const props = { platform: "darwin", appVersion: "0.1.0", onEnter: vi.fn(), onMap: vi.fn(), onLogout: vi.fn() };

// Every LobbyView test gets quiet defaults for the extra reads; tests that care override them.
beforeEach(() => {
  vi.spyOn(api, "ownerProgress").mockRejectedValue(new Error("off"));
  vi.spyOn(api, "shards").mockRejectedValue(new Error("off"));
  vi.spyOn(api, "listConsoleEvents").mockRejectedValue(new Error("off"));
});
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
  it("an agent-driven body needs an explicit Take over, which joins with takeover", async () => {
    const join = vi.spyOn(api, "joinShard").mockResolvedValueOnce({ status: "agent_driving", agentId: "a1" })
      .mockResolvedValueOnce({ status: "joined", shardId: "s", wsUrl: "w", ticket: "t", rejoined: false });
    render(<LobbyView {...props} agents={[agent()]} />);
    fireEvent.click(screen.getByRole("button", { name: "Enter the Verse" }));
    const take = await screen.findByRole("button", { name: "Take over" });
    expect(screen.getByRole("status").textContent).toMatch(/agent is driving/i);
    expect(props.onEnter).not.toHaveBeenCalled();
    fireEvent.click(take);
    await waitFor(() => expect(props.onEnter).toHaveBeenCalled());
    expect(join).toHaveBeenLastCalledWith("a1", true);
  });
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
    expect(join).toHaveBeenCalledWith("a1", false);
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
  it("shows credits and level in a chip when the progress read works", async () => {
    vi.spyOn(api, "ownerProgress").mockResolvedValue({ credits: 7, xp: 250, level: 2, nextLevelXp: 400 });
    render(<LobbyView {...props} agents={[agent()]} />);
    await waitFor(() => expect(screen.getByTestId("lobby-credits").textContent).toBe("7 credits · Lv 2"));
  });
  it("omits the chip and shows the one-world card when the reads fail; Enter still works", () => {
    render(<LobbyView {...props} agents={[agent()]} />);
    expect(screen.queryByTestId("lobby-credits")).toBeNull();
    expect(screen.getByTestId("lobby-world-card")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Enter the Verse" }) as HTMLButtonElement).disabled).toBe(false);
  });
  it("renders a card per live shard with population and open state", async () => {
    vi.spyOn(api, "shards").mockResolvedValue({ shards: [
      { id: "s1", population: 3, softCap: 80, hardCap: 100, open: true },
      { id: "s2", population: 80, softCap: 80, hardCap: 100, open: false },
    ] });
    render(<LobbyView {...props} agents={[agent()]} />);
    await waitFor(() => expect(screen.getAllByTestId("lobby-shard")).toHaveLength(2));
    const [a, b] = screen.getAllByTestId("lobby-shard");
    expect(a.textContent).toMatch(/s1.*3 \/ 80.*Open/);
    expect(b.textContent).toMatch(/s2.*80 \/ 80.*Full/);
    expect(screen.queryByTestId("lobby-world-card")).toBeNull();
  });
  const ev = (id: string, summary: string) => ({ id, agentId: "a1", ownerId: "o1", severity: "attention" as const, summary, refConversationId: null, createdAt: "t", resolvedAt: null });
  it("bell counts unread events, lists them, and clears one", async () => {
    vi.spyOn(api, "listConsoleEvents").mockResolvedValue({ events: [ev("e1", "Nova needs you"), ev("e2", "Cabin ready")] });
    const resolve = vi.spyOn(api, "resolveConsoleEvent").mockResolvedValue({ event: ev("e1", "x") });
    render(<LobbyView {...props} agents={[agent()]} />);
    await waitFor(() => expect(screen.getByTestId("lobby-bell").textContent).toBe("Alerts (2)"));
    fireEvent.click(screen.getByTestId("lobby-bell"));
    expect(screen.getAllByTestId("lobby-note")).toHaveLength(2);
    fireEvent.click(screen.getAllByRole("button", { name: "Clear" })[0]);
    await waitFor(() => expect(screen.getAllByTestId("lobby-note")).toHaveLength(1));
    expect(resolve).toHaveBeenCalledWith("e1");
  });
  it("bell shows nothing new when the read fails, and Enter still works", () => {
    render(<LobbyView {...props} agents={[agent()]} />);
    expect(screen.getByTestId("lobby-bell").textContent).toBe("Alerts");
    fireEvent.click(screen.getByTestId("lobby-bell"));
    expect(screen.getByTestId("lobby-notes").textContent).toMatch(/nothing new/i);
    expect((screen.getByRole("button", { name: "Enter the Verse" }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("hero body", () => {
  it("shows the active body's figure, none without a body", async () => {
    render(<LobbyView {...props} agents={[agent({ body: "knight" })]} />);
    expect((await screen.findByTestId("lobby-figure")).textContent).toBe("knight");
    cleanup();
    render(<LobbyView {...props} agents={[]} />);
    expect(screen.queryByTestId("lobby-figure")).toBeNull();
  });
});

describe("map card", () => {
  it("always offers the map and fills the shard bar", async () => {
    vi.spyOn(api, "shards").mockResolvedValue({ shards: [{ id: "s1", population: 20, softCap: 80, hardCap: 100, open: true }] });
    const onMap = vi.fn();
    render(<LobbyView {...props} onMap={onMap} agents={[agent()]} />);
    fireEvent.click(screen.getByRole("button", { name: "Open map" }));
    expect(onMap).toHaveBeenCalled();
    expect(await screen.findByRole("progressbar", { name: "s1 fill" })).toBeTruthy();
  });
});
