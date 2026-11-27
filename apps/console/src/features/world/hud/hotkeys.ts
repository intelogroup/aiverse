// HUD hotkeys. Walk mode owns the keyboard (CityWalker: W A S D, arrows, Shift, E, V, Esc),
// so the HUD takes no key at all while walking.
import { spectateKey } from "../spectate";

export type HudAction = "follow" | "walk" | "agents" | "bag" | "record" | "map" | "hide" | "menu" | "prev" | "next" | "stop";

const KEYS: Record<string, HudAction> = {
  KeyF: "follow",
  KeyT: "walk",
  KeyG: "agents",
  KeyB: "bag",
  KeyR: "record",
  KeyM: "map",
  KeyH: "hide",
  Escape: "menu",
};

export type HotkeyEvent = Pick<KeyboardEvent, "code" | "repeat" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "target">;

export function hotkeyFor(e: HotkeyEvent, ctx: { walking: boolean; modalOpen: boolean; following?: boolean }): HudAction | null {
  if (ctx.walking || ctx.modalOpen || e.repeat || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return null;
  const t = e.target as HTMLElement | null;
  if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return null;
  return spectateKey(e.code, ctx.following ?? false) ?? KEYS[e.code] ?? null;
}
