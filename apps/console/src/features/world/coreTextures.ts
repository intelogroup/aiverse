/**
 * "Are the first tile's textures in yet?" — the signal the load overlay waits on (tile mode only).
 *
 * deferTextures lets a tile mount on 1x1 gray placeholders and swaps the real textures in afterwards, so the first thing a phone
 * showed was the plaza in flat gray for several seconds, then textures popping in. The first GLB parsed is the core tile (the
 * plaza, the part you are looking at on opening), so its batch is the one we hold the overlay for. Later tiles stream in behind
 * the world and never gate anything.
 *
 * Outside tile mode nothing registers a batch, so the gate must read "ready" from the start; `coreTexturesPending()` is therefore
 * true only between a batch starting and its last texture settling (loaded or failed: a failed texture must not hold the world).
 */
let started = false;
let remaining = 0;
let startedAt = 0;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());

/** The first call starts the core batch of `count` textures and returns the per-texture settle callback; later calls get a no-op. */
export function beginCoreTextureBatch(count: number, now: number = performance.now()): () => void {
  if (started) return () => {};
  started = true;
  startedAt = now;
  remaining = count;
  if (count > 0) emit();
  return () => {
    if (remaining > 0 && --remaining === 0) emit();
  };
}

export const coreTexturesPending = (): boolean => started && remaining > 0;
export function subscribeCoreTextures(cb: () => void): () => void {
  subs.add(cb);
  return () => { subs.delete(cb); };
}
/** Test hook. */
export function resetCoreTextures(): void { started = false; remaining = 0; startedAt = 0; emit(); }

/** How long the overlay may be held for the core textures after the world mounted before it gives up and shows the gray world. */
export const CORE_TEXTURES_HOLD_MS = 5_000;

/**
 * May the REST of the world start downloading (streamed tiles, the far LOD, hero houses)? Measured on a 20 Mbps link: the core's five
 * tiny KTX2 textures queued behind ~25 MB of tiles, jpgs and a 4.9 MB clock tower that all started the moment the core mounted, so the
 * overlay sat on its 5 s hold until it ran out (16 s to ready). Holding the rest back until the core's textures settle (or the same hold
 * runs out) puts the whole link on the first view; the rest streams right behind it.
 */
export const coreHoldOver = (now: number = performance.now()): boolean => !coreTexturesPending() || now - startedAt >= CORE_TEXTURES_HOLD_MS;

/** True once the core batch has begun (the next batch is a streamed tile). */
export const coreBatchStarted = (): boolean => started;
