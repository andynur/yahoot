/**
 * The whole server: one Bun.serve for REST routes AND the WebSocket handler.
 * A module-level `server` reference is kept so the game engine can
 * `server.publish(pin, ...)` from anywhere (see ./bus).
 */
import { bindServer } from "./bus";
import { logError, logWarn } from "./log";
import { env } from "./env";
import { migrate } from "./db/migrate";
import * as engine from "./game/engine";
import { makeRoutes } from "./http/rest";
import { preflight } from "./http/respond";
import { serveWeb, reportWebBuild } from "./http/static";
import { handleUpgrade, websocket } from "./http/ws";
import { sweepStale } from "./state/store";

const server = Bun.serve({
  port: env.SERVER_PORT,
  hostname: env.BIND_HOST,
  /**
   * Bun's default is 10 s of inactivity. That is fine for the API, but a teacher
   * uploading a photo over a school's upstream link can easily stall longer than
   * that mid-body; 30 s covers it without holding sockets open for long.
   */
  idleTimeout: 30,
  routes: makeRoutes(),
  async fetch(req, server) {
    const url = new URL(req.url);
    if (url.pathname === "/ws") return handleUpgrade(req, server);
    if (req.method === "OPTIONS") return preflight(req);
    // Anything not claimed by an /api or /uploads route is the web app.
    const page = await serveWeb(req);
    if (page) return page;
    return new Response("not found", { status: 404 });
  },
  websocket,
  error(err) {
    logError("server_error", err);
    return new Response("internal error", { status: 500 });
  },
});

bindServer(server);

// Abandoned games (host closed the tab, never finished) would otherwise sit in
// the live tables forever — SQLite has no key expiry to do it for us.
const swept = await sweepStale();
if (swept) console.log(`swept ${swept} abandoned game(s)`);

// Sessions whose live state is already gone are still marked open in
// game_sessions, and show in the teacher's reports as "still open" forever.
const orphans = await engine.closeOrphanSessions();
if (orphans) console.log(`closed ${orphans} orphaned session(s)`);

// A restart must not lose an in-flight game — rebuild the auto-close timers.
await engine.rehydrate().catch((err) => {
  console.warn("rehydrate skipped:", err instanceof Error ? err.message : err);
});

/**
 * End games the host has walked away from.
 *
 * A closed tab or a dead wifi link would otherwise leave the session open for
 * good — its PIN reserved, its students waiting on a room nobody is driving.
 * The check is cheap (a subscriber count and one integer per live game), so it
 * runs often enough that the grace period in `machine.ABANDONED_AFTER_MS` is
 * what a teacher actually experiences.
 */
const ABANDON_SWEEP_INTERVAL_MS = 30_000;
setInterval(() => {
  void engine.sweepAbandoned().catch((err) => {
    logWarn("abandon_sweep_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  });
}, ABANDON_SWEEP_INTERVAL_MS).unref();

/**
 * The OS telling us it is running out of memory.
 *
 * A school self-hosting this has no dashboard and no alerting: when a quiz goes
 * sluggish, this log line is the only evidence of why. Deliberately just a
 * record — forcing a GC here would pause the process mid-question, which is
 * exactly the wrong thing to do to 80 phones waiting on an answer.
 */
process.on("memoryPressure", () => {
  logWarn("memory_pressure", {
    rssMb: Math.round(process.memoryUsage.rss() / 1024 / 1024),
    hint: "the machine is low on memory — check for other services on this box",
  });
});

await reportWebBuild();

console.log(`server  →  http://localhost:${server.port}`);
console.log(`ws      →  ws://localhost:${server.port}/ws`);
