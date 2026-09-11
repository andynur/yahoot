import { expect, test } from "bun:test";
import { OpsMonitor } from "./monitor";

test("ops monitor summarizes HTTP, WebSocket, and recent errors", () => {
  const monitor = new OpsMonitor();
  monitor.recordHttp("/api/quizzes/quiz-1", 200, 18);
  monitor.recordHttp("/api/quizzes/quiz-2", 500, 42);
  monitor.recordWsOpen("host");
  monitor.recordWsOpen("player");
  monitor.recordWsRejectedUpgrade();
  monitor.recordWsInvalidMessage();
  monitor.recordWsOutbound(100, 2);
  monitor.recordWsClose("player", 1006);
  monitor.recordError("scorer", new Error("database busy\nretrying"));

  const snapshot = monitor.snapshot();
  expect(snapshot.http.sinceStart).toEqual({
    requests: 2,
    errors4xx: 0,
    errors5xx: 1,
  });
  expect(snapshot.http.routes[0]).toMatchObject({
    route: "/api/quizzes/:id",
    requests: 2,
    errors: 1,
    averageMs: 30,
  });
  expect(snapshot.websocket).toMatchObject({
    active: 1,
    hosts: 1,
    players: 0,
    rejectedUpgrades: 1,
    invalidMessages: 1,
    outboundMessages: 2,
    outboundBytes: 200,
  });
  expect(snapshot.websocket.closeCodes).toEqual([{ code: 1006, count: 1 }]);
  expect(snapshot.errors.recent[0]).toMatchObject({
    source: "scorer",
    message: "database busy retrying",
  });
});
