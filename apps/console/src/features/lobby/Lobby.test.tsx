import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../../lib/api";

const apiMock = vi.hoisted(() => ({ createAgent: vi.fn(), listVerseInventory: vi.fn() }));
vi.mock("../../lib/api", () => ({
  api: apiMock,
  describeError: (err: unknown) => ({ message: err instanceof Error ? err.message : String(err) }),
}));
vi.mock("../../lib/toast", () => ({ pushToast: vi.fn() }));

import { Lobby } from "./Lobby";
import { SELECTED_BODY_KEY } from "./lobbyState";
import { loadComfort } from "../world/comfort";

const agent = (id: string, over: Partial<Agent> = {}): Agent => ({
  id,
  name: `Body ${id}`,
  agentCard: { capabilities: [] },
  status: "online",
  ...over,
});

function setup(agents: Agent[], props: Partial<React.ComponentProps<typeof Lobby>> = {}) {
  const onPlay = vi.fn();
  const onCreated = vi.fn();
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <Lobby agents={agents} onPlay={onPlay} onCreated={onCreated} onLogout={() => {}} {...props} />
    </QueryClientProvider>,
  );
  return { onPlay, onCreated };
}

beforeEach(() => {
  localStorage.clear();
  apiMock.listVerseInventory.mockResolvedValue({ items: [], progress: { credits: 120, xp: 45 } });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Lobby", () => {
  it("asks for a first body and disables Play when there are none (B1)", () => {
    setup([]);
    expect(screen.getByText("Create your first body")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Play" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("plays the first body by default (B2)", () => {
    const { onPlay } = setup([agent("a"), agent("b")]);
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(onPlay).toHaveBeenCalledWith("a");
  });

  it("remembers the default body when Play is pressed without choosing", () => {
    setup([agent("a"), agent("b")]);
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(localStorage.getItem(SELECTED_BODY_KEY)).toBe("a");
  });

  it("selecting another body changes Play and is remembered", () => {
    const { onPlay } = setup([agent("a"), agent("b")]);
    fireEvent.click(screen.getByRole("tab", { name: "Bodies" }));
    fireEvent.click(screen.getByRole("button", { name: "Select Body b" }));
    fireEvent.click(screen.getByRole("tab", { name: "Play" }));
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(onPlay).toHaveBeenCalledWith("b");
    expect(localStorage.getItem(SELECTED_BODY_KEY)).toBe("b");
  });

  it("hides killed bodies", () => {
    setup([agent("a"), agent("k", { killedAt: "2026-12-01T00:00:00Z" })]);
    fireEvent.click(screen.getByRole("tab", { name: "Bodies" }));
    expect(screen.queryByText("Body k")).toBeNull();
  });

  it("shows account credits and XP", async () => {
    setup([agent("a")]);
    await screen.findByText("120 credits");
    expect(screen.getByText("45 XP")).toBeTruthy();
  });

  it("creates a body, selects it, and tells the parent", async () => {
    apiMock.createAgent.mockResolvedValue({ agent: agent("n", { name: "Nova" }), agentToken: "t" });
    const { onCreated } = setup([]);
    fireEvent.change(screen.getByLabelText("Body name"), { target: { value: "Nova" } });
    fireEvent.click(screen.getByRole("button", { name: "Create body" }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("n"));
    expect(apiMock.createAgent).toHaveBeenCalledWith("Nova", []);
    expect(localStorage.getItem(SELECTED_BODY_KEY)).toBe("n");
  });

  it("shows the server's reason inline when the name is taken (B6)", async () => {
    apiMock.createAgent.mockRejectedValue(new Error("name taken"));
    const { onCreated } = setup([]);
    fireEvent.change(screen.getByLabelText("Body name"), { target: { value: "Nova" } });
    fireEvent.click(screen.getByRole("button", { name: "Create body" }));
    await screen.findByText("name taken");
    expect(onCreated).not.toHaveBeenCalled();
  });

  it("does not submit an empty name", () => {
    setup([]);
    fireEvent.click(screen.getByRole("button", { name: "Create body" }));
    expect(apiMock.createAgent).not.toHaveBeenCalled();
  });

  it("settings sliders persist volumes", () => {
    setup([agent("a")]);
    fireEvent.click(screen.getByRole("tab", { name: "Settings" }));
    fireEvent.change(screen.getByLabelText("Master volume"), { target: { value: "0.4" } });
    expect(loadComfort().masterVolume).toBe(0.4);
  });

  it("signs out", () => {
    const onLogout = vi.fn();
    setup([agent("a")], { onLogout });
    fireEvent.click(screen.getByRole("tab", { name: "Settings" }));
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(onLogout).toHaveBeenCalled();
  });
});
