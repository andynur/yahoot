import type { Server, ServerWebSocket } from "bun";
import type { ServerToClient } from "@shared/protocol";
import type { SocketData } from "./socket";
import { opsMonitor } from "./monitor";

/**
 * Thin wrapper over Bun's native WebSocket pub/sub. The engine talks to clients
 * only through here, so every outbound message is typed against the shared
 * protocol and nothing is hand-serialized at call sites.
 *
 * Topics:
 *   <pin>            — public game events (everyone in the room, host + players)
 *   host:<pin>       — host-screen-only events (players don't render them)
 *   player:<id>      — private events for one player's socket(s)
 *
 * Use `host:<pin>` for anything only the projector shows. Per-answer messages on
 * the public topic are O(players²) fan-out during the burst — 200 answers to 200
 * subscribers is 40k frames per question, all but one of them discarded.
 */
let server: Server<SocketData> | null = null;

export function bindServer(s: Server<SocketData>): void {
  server = s;
}

export function publish(topic: string, message: ServerToClient): void {
  const payload = JSON.stringify(message);
  const recipients = server?.subscriberCount(topic) ?? 0;
  opsMonitor.recordWsOutbound(payload.length, recipients);
  server?.publish(topic, payload);
}

export function send(
  ws: ServerWebSocket<SocketData>,
  message: ServerToClient,
): void {
  const payload = JSON.stringify(message);
  opsMonitor.recordWsOutbound(payload.length);
  ws.send(payload);
}

export const playerTopic = (playerId: string): string => `player:${playerId}`;
export const hostTopic = (pin: string): string => `host:${pin}`;

/**
 * Is a host screen currently connected to this game?
 *
 * Bun tracks subscribers per topic, so this is a counter read rather than any
 * bookkeeping of our own — and because `host:<pin>` is subscribed in the socket's
 * `open` and dropped in its `close`, it is exactly as current as the connection.
 * The abandoned-game sweep uses it to tell "the teacher is still on the projector"
 * apart from "the tab is gone".
 */
export function hostOnline(pin: string): boolean {
  return (server?.subscriberCount(hostTopic(pin)) ?? 0) > 0;
}
