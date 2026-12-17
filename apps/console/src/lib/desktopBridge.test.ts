import { describe, expect, it } from "vitest";
import { getDesktopBridge } from "./desktopBridge";

describe("getDesktopBridge", () => {
  it("is null in a browser (no bridge)", () => {
    expect(getDesktopBridge({})).toBeNull();
  });
  it("returns the bridge the shell injects", () => {
    const signOut = async () => true;
    expect(getDesktopBridge({ aiverseDesktop: { platform: "win32", appVersion: "0.1.0", signOut } })).toEqual({
      platform: "win32",
      appVersion: "0.1.0",
      signOut,
    });
  });
  it("older shell without signOut: calling it is a safe no-op", async () => {
    const b = getDesktopBridge({ aiverseDesktop: { platform: "win32", appVersion: "0.1.0" } });
    expect(await b?.signOut()).toBe(false);
  });
  it("rejects a malformed or spoofed object", () => {
    for (const bad of [true, "x", 1, {}, { platform: 1, appVersion: "1" }, { platform: "darwin" }])
      expect(getDesktopBridge({ aiverseDesktop: bad })).toBeNull();
  });
});
