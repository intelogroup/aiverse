import type { WorldService } from "@aiverse/world-sim/worldService";

/** The one place an act is run, for the internal HTTP route and the player sockets alike, so replay detection, name handling and
 *  the settle-before-answer step cannot drift apart. Rate limiting stays with the caller (one Bucket per body). */
export type ActService = Pick<WorldService, "has" | "actRecord" | "act">;

export async function runAct(service: ActService, bodyId: string, msg: { id?: unknown; action?: unknown; name?: unknown }) {
  // A replay is the same id again: idempotent, answered 200 over HTTP and "replay" over the socket, and the gateway does not count it.
  const replay = typeof msg.id === "string" && service.has(bodyId) && service.actRecord(bodyId, msg.id) !== undefined;
  // `name` is the speaker's display name, set by the gateway (an agent cannot choose it); only `say` uses it.
  const name = typeof msg.name === "string" ? msg.name.slice(0, 60) : undefined;
  const act = service.act(bodyId, msg.id as string, msg.action, { name });
  // Refusals the executor decides on the spot (unknown place, busy, seated) settle in a promise callback. Let those callbacks run
  // so the answer says "settled: unknown place" instead of "running" (a cold model read the running answer as success and stopped,
  // cold-world eval 2026-12-02). A real walk still answers running.
  if (act.state === "running") await new Promise((r) => setImmediate(r));
  return { act, replay };
}
