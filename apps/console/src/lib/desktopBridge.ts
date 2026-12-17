// The Electron shell (apps/desktop) injects `window.aiverseDesktop` through its
// preload. Its presence is the only signal the console uses to show the desktop
// lobby (docs/LOBBY-SPEC.md). It is a UI switch, not a security control: the
// gateway never trusts the client to say which door it came through.
export interface AiverseDesktopBridge {
  readonly platform: string;
  readonly appVersion: string;
  /** Wipes the shell's stored session (token, cookies, caches). Resolves true when done. */
  readonly signOut: () => Promise<boolean>;
}

export function getDesktopBridge(w: { aiverseDesktop?: unknown } = window as unknown as { aiverseDesktop?: unknown }): AiverseDesktopBridge | null {
  const b = w.aiverseDesktop as Partial<AiverseDesktopBridge> | undefined;
  if (!b || typeof b.platform !== "string" || typeof b.appVersion !== "string") return null;
  const signOut = typeof b.signOut === "function" ? b.signOut : async () => false;
  return { platform: b.platform, appVersion: b.appVersion, signOut };
}
