import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const apiMock = vi.hoisted(() => ({ deleteAccount: vi.fn() }));
vi.mock("../../lib/api", () => ({
  api: apiMock,
  describeError: (err: unknown) => ({ message: err instanceof Error ? err.message : String(err) }),
}));
vi.mock("../../lib/toast", () => ({ pushToast: vi.fn() }));

import { DeleteAccountModal } from "./DeleteAccountModal";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function submit(onDeleted: () => void) {
  render(<DeleteAccountModal onClose={() => {}} onDeleted={onDeleted} />);
  fireEvent.change(screen.getByLabelText("your password"), { target: { value: "password123" } });
  fireEvent.click(screen.getByRole("button", { name: "Delete my account" }));
}

describe("DeleteAccountModal", () => {
  it("deletes with the password and signs out", async () => {
    apiMock.deleteAccount.mockResolvedValue({ ok: true });
    const onDeleted = vi.fn();
    submit(onDeleted);
    await waitFor(() => expect(onDeleted).toHaveBeenCalled());
    expect(apiMock.deleteAccount).toHaveBeenCalledWith("password123");
  });

  it("stays signed in and shows the reason when the server refuses", async () => {
    apiMock.deleteAccount.mockRejectedValue(new Error("password is incorrect"));
    const onDeleted = vi.fn();
    submit(onDeleted);
    await screen.findByText("password is incorrect");
    expect(onDeleted).not.toHaveBeenCalled();
  });
});
