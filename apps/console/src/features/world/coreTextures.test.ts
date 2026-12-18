import { beforeEach, describe, expect, it, vi } from "vitest";
import { CORE_TEXTURES_HOLD_MS, beginCoreTextureBatch, coreHoldOver, coreTexturesPending, resetCoreTextures, subscribeCoreTextures } from "./coreTextures";

describe("coreTextures", () => {
  beforeEach(() => resetCoreTextures());

  it("is not pending before any batch (non-tile builds never register one)", () => {
    expect(coreTexturesPending()).toBe(false);
  });

  it("is pending until the last texture of the FIRST batch settles, and notifies", () => {
    const cb = vi.fn();
    const off = subscribeCoreTextures(cb);
    const settle = beginCoreTextureBatch(2);
    expect(coreTexturesPending()).toBe(true);
    settle();
    expect(coreTexturesPending()).toBe(true);
    settle();
    expect(coreTexturesPending()).toBe(false);
    expect(cb).toHaveBeenCalledTimes(2); // batch started, batch finished
    off();
  });

  it("later batches (streamed tiles) never hold anything", () => {
    beginCoreTextureBatch(1)();
    const later = beginCoreTextureBatch(5);
    expect(coreTexturesPending()).toBe(false);
    later(); later();
    expect(coreTexturesPending()).toBe(false);
  });

  it("an empty core batch is not pending", () => {
    beginCoreTextureBatch(0);
    expect(coreTexturesPending()).toBe(false);
  });

  it("extra settle calls cannot drive the counter negative or re-notify", () => {
    const cb = vi.fn();
    subscribeCoreTextures(cb);
    const settle = beginCoreTextureBatch(1);
    settle(); settle(); settle();
    expect(coreTexturesPending()).toBe(false);
    expect(cb).toHaveBeenCalledTimes(2);
  });

  describe("coreHoldOver: the rest of the world's downloads wait for the core's textures", () => {
    it("is open when no batch was registered (non-tile builds)", () => {
      expect(coreHoldOver(0)).toBe(true);
    });
    it("is closed while the core batch is pending and its hold has not run out", () => {
      beginCoreTextureBatch(2, 1_000);
      expect(coreHoldOver(1_000)).toBe(false);
      expect(coreHoldOver(1_000 + CORE_TEXTURES_HOLD_MS - 1)).toBe(false);
    });
    it("opens when the last core texture settles", () => {
      const settle = beginCoreTextureBatch(1, 1_000);
      settle();
      expect(coreHoldOver(1_001)).toBe(true);
    });
    it("opens when the hold runs out (a stuck texture must not freeze streaming)", () => {
      beginCoreTextureBatch(1, 1_000);
      expect(coreHoldOver(1_000 + CORE_TEXTURES_HOLD_MS)).toBe(true);
    });
  });
});
