import type { Server, WebSocketHandler } from "bun";
import type { PlayerHandle, createPlayerSessions } from "./playerSessions";

// Bun glue for playerSessions: one upgrade path, handlers that forward to the transport-agnostic session.
export const SHARD_WS_PATH = "/shard/ws";
export type WsData = { handle?: PlayerHandle };

export function upgradeShardWs(req: Request, server: Server<WsData>): Response | undefined {
  if (server.upgrade(req, { data: {} as WsData })) return undefined; // upgraded: Bun sends the 101
  return new Response("websocket upgrade required", { status: 426 });
}

export function shardWsHandlers(sessions: ReturnType<typeof createPlayerSessions>): WebSocketHandler<WsData> {
  return {
    maxPayloadLength: 8 * 1024, // hello now, intents in step 4 (about 1-3 KB/s per player)
    idleTimeout: 60,
    open(ws) { ws.data.handle = sessions.open({ send: (d) => void ws.send(d), close: (c, r) => ws.close(c, r) }); },
    message(ws, m) { if (typeof m === "string") void ws.data.handle?.message(m); },
    close(ws) { ws.data.handle?.close(); },
  };
}
