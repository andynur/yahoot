import { setTimeout as sleep } from "node:timers/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import { Database } from "./sqlite";
import { createHmac } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { OpsSnapshot } from "../apps/web/src/api";
import { connect } from "./rust-game-fixture";
import { buildLegacyFixture, fixturePassword } from "./rust-legacy-fixture";

const root = resolve(import.meta.dirname, "..");
const binary = resolve(process.argv[2] ?? "target/release/yahoot-server");
const secret = "yahoot-ops-smoke-secret";
const password = "yahoot-ops-smoke-password";
const origin = "https://ops.example.test";
const quizId = "20000000-0000-4000-8000-000000000001";
const sandbox = await mkdtemp(join(tmpdir(), "yahoot-rust-ops-"));

function cookieValue(response: Response, clearing = false) {
  const cookie = response.headers.get("set-cookie");
  assert(cookie);
  const attributes = `Path=/api/ops; Max-Age=${clearing ? 0 : 43200}; HttpOnly; Secure; SameSite=Strict`;
  assert(cookie.endsWith(`; ${attributes}`));
  const value = cookie.split(";")[0]!;
  assert.match(
    value,
    clearing ? /^yahoot_ops=$/ : /^yahoot_ops=\d+\.[\w-]{43}$/,
  );
  if (!clearing) {
    const expires = Number(value.slice("yahoot_ops=".length).split(".")[0]);
    assert(Math.abs(expires - Date.now() - 43_200_000) < 5_000);
  }
  return value;
}

function request(server: { base: string }, path: string, init?: RequestInit) {
  return fetch(server.base + path, {
    signal: AbortSignal.timeout(3000),
    ...init,
  });
}

function post(
  server: { base: string },
  path: string,
  data: unknown,
  headers?: Record<string, string>,
) {
  return request(server, path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(data),
  });
}

async function start(
  label: string,
  databasePath: string,
  uploads: string,
  hash: string,
) {
  const logPath = join(sandbox, `${label}.log`);
  const log = openSync(logPath, "w");
  const server = (() => {
    try {
      return spawn(binary, {
        cwd: root,
        env: {
          ...process.env,
          BIND_HOST: "127.0.0.1",
          PORT: "0",
          NODE_ENV: "production",
          JWT_SECRET: secret,
          OPS_PASSWORD_HASH: hash,
          WEB_ORIGIN: origin,
          WEB_DIST: join(root, "apps/web/dist") + "/",
          DATABASE_PATH: databasePath,
          UPLOAD_DIR: uploads,
          ALLOW_REGISTRATION: "0",
        },
        stdio: ["ignore", log, log],
      });
    } finally {
      closeSync(log);
    }
  })();
  const exited = once(server, "close").then(([code]) => code);
  servers.push({ server, exited });
  const readLog = () => readFile(logPath, "utf8");
  const expires = Date.now() + 10_000;
  while (Date.now() < expires && server.exitCode === null) {
    const logs = await readLog();
    const port = logs
      .split("\n")
      .slice(0, -1)
      .map((line) => JSON.parse(line))
      .find((entry) => entry.event === "server_listening")
      ?.address.match(/^127\.0\.0\.1:(\d+)$/)?.[1];
    if (port)
      return { base: `http://127.0.0.1:${port}`, server, exited, readLog };
    await sleep(25);
  }
  assert.fail(await readLog());
}

async function inspect(server: { base: string }) {
  const health = await request(server, "/api/health");
  assert.equal(health.status, 200);
  const probe = await health.json();
  assert.equal(probe.ok, true);
  assert.equal(probe.checks[0]?.name, "sqlite");
  assert.equal(probe.checks[0]?.ok, true);

  const preflight = await request(server, "/api/ops/login", {
    method: "OPTIONS",
    headers: { origin },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), origin);
  assert.equal(
    preflight.headers.get("access-control-allow-credentials"),
    "true",
  );
  const unauthenticated = await request(server, "/api/ops/monitor");
  assert.equal(unauthenticated.status, 401);
  assert.deepEqual(await unauthenticated.json(), {
    error: "operations sign-in required",
  });
  assert.equal((await post(server, "/api/ops/logout", {})).status, 401);
  const malformed = await request(server, "/api/ops/login", {
    method: "POST",
    body: "{",
  });
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: "invalid JSON body" });
  for (const password of ["", "a".repeat(201), false]) {
    const invalid = await post(server, "/api/ops/login", { password });
    assert.equal(invalid.status, 422);
  }
  const wrong = await post(server, "/api/ops/login", { password: "wrong" });
  assert.equal(wrong.status, 401);
  assert.deepEqual(await wrong.json(), {
    error: "invalid operations password",
  });
  const login = await post(server, "/api/ops/login", { password });
  assert.equal(login.status, 200);
  assert.deepEqual(await login.json(), { ok: true });
  const ownCookie = cookieValue(login);
  const cookie = ownCookie;
  const expired = Date.now() - 1;
  const signature = createHmac("sha256", secret)
    .update(`yahoot-ops:${expired}`)
    .digest("base64url");
  for (const invalidCookie of [
    `${cookie}A`,
    `yahoot_ops=${expired}.${signature}`,
  ]) {
    const denied = await request(server, "/api/ops/monitor", {
      headers: { cookie: invalidCookie },
    });
    assert.equal(denied.status, 401);
  }
  const teacher = await post(server, "/api/auth/login", {
    email: "teacher@example.test",
    password: fixturePassword,
  });
  assert.equal(teacher.status, 200);
  const { token } = await teacher.json();
  assert.equal(
    (
      await request(server, "/api/ops/monitor", {
        headers: { authorization: `Bearer ${token}` },
      })
    ).status,
    401,
  );
  assert.equal(
    (await request(server, "/api/games/active", { headers: { cookie } }))
      .status,
    401,
  );

  const active = await post(
    server,
    "/api/games",
    { quizId },
    { authorization: `Bearer ${token}` },
  );
  assert.equal(active.status, 201);
  const { pin } = await active.json();
  const player = connect(server.base, pin, "player");
  const host = connect(server.base, pin, "host", token);
  await player.next("STATE_SNAPSHOT");
  await host.next("STATE_SNAPSHOT");
  player.send({
    type: "PLAYER_JOIN",
    pin,
    nickname: "Ops Fixture Player",
    avatar: "🦊",
  });
  await host.next("PLAYER_JOINED");
  await player.next("PLAYER_JOINED");
  await player.next("STATE_SNAPSHOT");
  player.ws.send("{");
  await player.next("ERROR");
  assert.equal((await request(server, "/ws")).status, 400);
  const readSnapshot = async () => {
    const response = await request(server, "/api/ops/monitor", {
      headers: { cookie },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/json");
    return (await response.json()) as OpsSnapshot;
  };
  const snapshot = await readSnapshot();
  assert(Number.isFinite(Date.parse(snapshot.generatedAt)));
  assert(snapshot.process.rssBytes > 0);
  assert(snapshot.process.cpuCores >= 1 && snapshot.process.cpuPercent >= 0);
  assert.equal(snapshot.websocket.hosts, 1);
  assert.equal(snapshot.websocket.players, 1);
  assert.equal(snapshot.websocket.active, 2);
  assert.equal(snapshot.websocket.peak, 2);
  assert.equal(snapshot.websocket.openedSinceStart, 2);
  assert.equal(snapshot.websocket.rejectedUpgrades, 1);
  assert.equal(snapshot.websocket.invalidMessages, 1);
  assert(snapshot.websocket.outboundMessages >= 6);
  assert(snapshot.websocket.outboundBytes > 0);
  assert(snapshot.http.sinceStart.errors4xx >= 9);
  assert.equal(snapshot.http.sinceStart.errors5xx, 0);
  assert(snapshot.http.lastFiveMinutes.requests > 0);
  assert(
    snapshot.http.routes.some((route) => route.route === "/api/ops/monitor"),
  );
  assert.deepEqual(snapshot.errors, {
    sinceStart: 0,
    lastFiveMinutes: 0,
    recent: [],
  });
  assert.equal(snapshot.games.active.length, 1);
  const game = snapshot.games.active[0]!;
  assert.deepEqual(
    { ...game, idleSeconds: 0 },
    { pin, state: "LOBBY", players: 1, idleSeconds: 0 },
  );
  assert(game.idleSeconds >= 0);
  player.ws.close(1000);
  let closed = await readSnapshot();
  for (
    let attempt = 0;
    attempt < 20 && closed.websocket.closedSinceStart === 0;
    attempt++
  ) {
    await sleep(20);
    closed = await readSnapshot();
  }
  assert.equal(closed.websocket.active, 1);
  assert.equal(closed.websocket.closedSinceStart, 1);
  assert.deepEqual(closed.websocket.closeCodes, [{ code: 1000, count: 1 }]);

  const logout = await post(server, "/api/ops/logout", {}, { cookie });
  assert.equal(logout.status, 200);
  assert.deepEqual(await logout.json(), { ok: true });
  cookieValue(logout, true);
  for (let attempt = 0; attempt < 10; attempt++) {
    assert.equal(
      (await post(server, "/api/ops/login", { password: "wrong" })).status,
      401,
    );
  }
  const throttled = await post(server, "/api/ops/login", { password });
  assert.equal(throttled.status, 429);
  assert.deepEqual(await throttled.json(), {
    error: "too many attempts — try again later",
  });
  assert(Number(throttled.headers.get("retry-after")) > 0);
  assert.equal(
    (
      await post(server, "/api/auth/login", {
        email: "teacher@example.test",
        password: fixturePassword,
      })
    ).status,
    200,
  );
  return { ownCookie, closed, host, pin };
}

const servers: Array<{
  server: ReturnType<typeof spawn>;
  exited: Promise<number | null>;
}> = [];
try {
  const bcrypt = "$2b$04$SGrOo0p8sll.TMpFeT896ePlr8qtrpxaF5wknyerIRAmKEPEQsEoi";
  const argon2 =
    "$argon2id$v=19$m=65536,t=2,p=1$2CvpVXbDdjuI1Kfa3+kZQDFnq+4uw3FyEaCfkdG78xU$Y03QzsZ5rSlqGMRydLBPUFPFT5V4sZ+yGHmA9Sim/7U";
  const rust = await buildLegacyFixture(join(sandbox, "rust"));
  const target = await start("rust", rust.databasePath, rust.uploads, bcrypt);
  const rustOps = await inspect(target);
  const closed = new Promise<number>((resolve) => {
    rustOps.host.ws.addEventListener("close", (event) => resolve(event.code), {
      once: true,
    });
  });
  target.server.kill("SIGTERM");
  assert.equal(await Promise.race([closed, sleep(5000).then(() => -1)]), 1001);
  assert.equal(await target.exited, 0);
  const logs = (await target.readLog())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    logs.map((log) => log.event),
    [
      "server_listening",
      "ops_login_throttled",
      "server_stopping",
      "server_stopped",
    ],
  );
  for (const value of [
    secret,
    password,
    bcrypt,
    rustOps.ownCookie,
    "Ops Fixture Player",
  ]) {
    assert(!(await target.readLog()).includes(value));
  }
  const stopped = new Database(rust.databasePath, { create: false });
  try {
    assert.deepEqual(stopped.query("PRAGMA integrity_check").values(), [
      ["ok"],
    ]);
  } finally {
    stopped.close();
  }
  const restarted = await start(
    "restart",
    rust.databasePath,
    rust.uploads,
    argon2,
  );
  assert.equal((await request(restarted, "/api/health")).status, 200);
  const restored = await request(restarted, "/api/ops/monitor", {
    headers: { cookie: rustOps.ownCookie },
  });
  assert.equal(restored.status, 200);
  const snapshot = (await restored.json()) as OpsSnapshot;
  assert.equal(snapshot.games.active[0]?.pin, rustOps.pin);
  assert.equal(snapshot.games.active[0]?.players, 1);
  assert.equal(snapshot.websocket.openedSinceStart, 0);
  assert.equal(
    (await post(restarted, "/api/ops/login", { password })).status,
    200,
  );
  restarted.server.kill("SIGINT");
  assert.equal(await restarted.exited, 0);
  console.log("Verified operations cookies and Rust shutdown and restart.");
} finally {
  for (const { server, exited } of servers) {
    if (server.exitCode === null && server.signalCode === null)
      server.kill("SIGKILL");
    await exited;
  }
  await rm(sandbox, { recursive: true, force: true });
}
