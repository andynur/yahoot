import assert from "node:assert/strict";
import { Database } from "./sqlite";
import { createHmac } from "node:crypto";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildLegacyFixture, fixturePassword } from "./rust-legacy-fixture";
import { withRustServer } from "./rust-test-server";

const contract = JSON.parse(
  await readFile(
    new URL(
      "../docs/rust-migration/fixtures/bun-contract.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const secret = "yahoot-rust-teacher-fixture-secret";
function signTeacherToken(sub: string) {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const iat = Math.floor(Date.now() / 1000);
  const claims = `${encode({ alg: "HS256" })}.${encode({ sub, iat, exp: iat + 604800 })}`;
  return `${claims}.${createHmac("sha256", secret).update(claims).digest("base64url")}`;
}
const teacher = "10000000-0000-4000-8000-000000000001";
const other = "10000000-0000-4000-8000-000000000002";
const quizId = "20000000-0000-4000-8000-000000000001";
const nextQuiz = "20000000-0000-4000-8000-000000000003";
const emptyQuiz = "20000000-0000-4000-8000-000000000004";
const otherQuiz = "20000000-0000-4000-8000-000000000005";
const credentials = {
  email: "teacher@example.test",
  password: fixturePassword,
};
const longPassword = "legacy-bcrypt-password-".repeat(5);

const temp = await mkdtemp(join(tmpdir(), "yahoot-rust-teacher-"));
try {
  const { databasePath } = await buildLegacyFixture(join(temp, "legacy"));
  const db = new Database(databasePath);
  try {
    // Historical bcrypt fixture for a password longer than 72 bytes.
    const bcrypt =
      "$2b$04$iR8aFFS0AcYrCbCgE31ure/ew/z32qHRzHX.zWXuBI9nuIIMvnwbu";
    db.run("UPDATE teachers SET password_hash = ? WHERE id = ?", [
      bcrypt,
      other,
    ]);
    db.run(
      "INSERT INTO quizzes (id, teacher_id, title, created_at, updated_at) VALUES (?, ?, 'Next Quiz', '', ''), (?, ?, 'Empty Quiz', '', ''), (?, ?, 'Other Quiz', '', '')",
      [nextQuiz, teacher, emptyQuiz, teacher, otherQuiz, other],
    );
    for (const id of [nextQuiz, otherQuiz]) {
      db.run(
        `INSERT INTO questions (id, quiz_id, position, prompt, choices, correct_index)
         SELECT ?, ?, position, prompt, choices, correct_index
         FROM questions WHERE quiz_id = ?`,
        [`test-question-${id}`, id, quizId],
      );
    }

    let finalPin: string;
    await withRustServer(databasePath, secret, async (base) => {
      const teacherToken = await signTeacherToken(teacher);
      const otherToken = await signTeacherToken(other);
      const api = async (
        path: string,
        method: string,
        token?: string,
        data?: unknown,
      ) => {
        const response = await fetch(`${base}${path}`, {
          method,
          headers: {
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...(data !== undefined
              ? { "content-type": "application/json" }
              : {}),
          },
          body: typeof data === "string" ? data : JSON.stringify(data),
          signal: AbortSignal.timeout(5000),
        });
        const contentType = response.headers.get("content-type");
        const body =
          contentType === "application/json"
            ? await response.json()
            : await response.text();
        return {
          status: response.status,
          body,
          contentType,
          retryAfter: response.headers.get("retry-after"),
        };
      };
      const match = (
        name: string,
        { status, body, contentType }: Awaited<ReturnType<typeof api>>,
      ) =>
        assert.deepEqual(
          { status, body, contentType },
          contract.rest[name],
          name,
        );
      const login = (data: unknown) =>
        api("/api/auth/login", "POST", undefined, data);
      const active = (token?: string) => api("/api/games/active", "GET", token);
      const create = (id: string, token = teacherToken) =>
        api("/api/games", "POST", token, { quizId: id });
      const close = (pin: string, token = teacherToken) =>
        api(`/api/games/${pin}`, "DELETE", token);

      match("no bearer token", await active());
      match("invalid bearer signature", await active(teacherToken + "a"));
      const payload = Buffer.from(
        JSON.stringify({
          sub: teacher,
          exp: Math.floor(Date.now() / 1000) - 1,
        }),
      ).toString("base64url");
      const expired = `${teacherToken.split(".")[0]}.${payload}`;
      match(
        "expired bearer token",
        await active(
          `${expired}.${createHmac("sha256", secret).update(expired).digest("base64url")}`,
        ),
      );
      match("invalid JSON", await login("{"));
      match("invalid credentials shape", await login({}));
      match(
        "wrong password",
        await login({ ...credentials, password: "wrong-password" }),
      );
      const loggedIn = await login(credentials);
      const [header, claims, signature] = (loggedIn.body.token as string).split(
        ".",
      );
      assert(header && claims && signature);
      assert.equal(
        signature,
        createHmac("sha256", secret)
          .update(`${header}.${claims}`)
          .digest("base64url"),
      );
      const tokenClaims = JSON.parse(
        Buffer.from(claims, "base64url").toString(),
      );
      assert.equal(tokenClaims.exp - tokenClaims.iat, 7 * 24 * 60 * 60);
      assert.deepEqual(
        {
          header: JSON.parse(Buffer.from(header, "base64url").toString()),
          claims: { ...tokenClaims, iat: "<issued_at>", exp: "<expires_at>" },
        },
        contract.wire.loginToken,
      );
      match("legacy password login", {
        ...loggedIn,
        body: { ...loggedIn.body, token: "<login_token>" },
      });
      const bcryptLogin = await login({
        email: "other@example.test",
        password: longPassword,
      });
      assert.equal(bcryptLogin.status, 200);
      assert.equal(
        JSON.parse(
          Buffer.from(
            bcryptLogin.body.token.split(".")[1],
            "base64url",
          ).toString(),
        ).sub,
        other,
      );

      match("inactive before create", await active(teacherToken));
      assert.equal((await create(quizId, otherToken)).status, 404);
      const responses = await Promise.all([create(quizId), create(quizId)]);
      const created = responses.find(({ status }) => status === 201);
      const resumed = responses.find(({ status }) => status === 200);
      assert(created && resumed);
      const { pin, sessionId } = created.body;
      assert.match(pin, /^[1-9][0-9]{5}$/);
      assert.match(sessionId, /^[0-9a-f-]{36}$/);
      assert.equal(resumed.body.pin, pin);
      assert.equal(resumed.body.sessionId, sessionId);
      const mask = (body: Record<string, unknown>) => ({
        ...body,
        pin: "<pin>",
        sessionId: "<session_id>",
      });
      match("create game", { ...created, body: mask(created.body) });
      match("resume game", { ...resumed, body: mask(resumed.body) });
      const mine = await active(loggedIn.body.token);
      assert.equal(mine.body.game.pin, pin);
      assert.equal(mine.body.game.sessionId, sessionId);
      match("active game", { ...mine, body: { game: mask(mine.body.game) } });
      match("inactive before create", await active(otherToken));
      assert.equal((await close(pin, otherToken)).status, 404);
      const otherGame = await create(otherQuiz, otherToken);
      assert.equal(otherGame.status, 201);
      assert.equal(
        (await active(otherToken)).body.game.pin,
        otherGame.body.pin,
      );
      assert.equal((await active(teacherToken)).body.game.pin, pin);
      assert.equal((await close(otherGame.body.pin)).status, 404);
      assert.equal((await close(otherGame.body.pin, otherToken)).status, 200);

      const hostPath = `/ws?role=host&pin=${pin.slice(0, 3)}%20${pin.slice(3)}`;
      match("host upgrade requires JWT", await api(hostPath, "GET"));
      const hostUrl = (token: string) => `${hostPath}&token=${token}`;
      assert.equal((await api(hostUrl(otherToken), "GET")).status, 403);
      assert.equal((await api(hostUrl(teacherToken), "GET")).status, 426);
      await Promise.all([
        checkSocket(base, hostUrl(teacherToken), "open"),
        checkSocket(base, hostUrl(otherToken), "error"),
      ]);

      const snapshot = db
        .query<{ snapshot: string }, [string]>(
          "SELECT snapshot FROM live_games WHERE pin = ?",
        )
        .get(pin);
      assert(snapshot);
      const lobby = JSON.parse(snapshot.snapshot);
      assert.equal(lobby.state, "LOBBY");
      assert.equal(lobby.current, null);
      assert.equal(lobby.questions[0].correctIndex, 0);
      assert.equal(lobby.questions[0].media.url, "/uploads/fixture.gif");
      assert.equal((await create(emptyQuiz)).status, 422);
      assert.equal((await active(teacherToken)).body.game.pin, pin);

      db.run(
        "INSERT INTO live_players VALUES (?, 'z', 'Zoë', '🦊', 1), (?, 'a', 'écho', '🐱', 2)",
        [pin, pin],
      );
      db.run(
        "INSERT INTO live_scores VALUES (?, 'z', 20, 1), (?, 'a', 20, 1)",
        [pin, pin],
      );
      db.run("INSERT INTO live_log VALUES (?, 'a', '[{\"points\":20}]')", [
        pin,
      ]);
      db.run(`CREATE TRIGGER fail_new_lobby BEFORE INSERT ON live_games
              BEGIN SELECT RAISE(ABORT, 'fixture lobby insert failed'); END`);
      try {
        assert.equal((await create(nextQuiz)).status, 500);
        assert.equal((await active(teacherToken)).body.game.pin, pin);
        assert.deepEqual(
          db
            .query("SELECT count(*) FROM game_results WHERE session_id = ?")
            .values(sessionId),
          [[0]],
        );
      } finally {
        db.run("DROP TRIGGER fail_new_lobby");
      }
      const replacement = await create(nextQuiz);
      assert.equal(replacement.status, 201);
      assert.equal((await api(hostUrl(teacherToken), "GET")).status, 403);
      assert.equal((await close(pin)).status, 404);
      assert.deepEqual(
        db
          .query("SELECT status FROM game_sessions WHERE id = ?")
          .values(sessionId),
        [["ended"]],
      );
      assert.deepEqual(
        db
          .query(
            "SELECT nickname, final_score, final_rank, correct_count, answers FROM game_results WHERE session_id = ? ORDER BY final_rank",
          )
          .values(sessionId),
        [
          ["écho", 20, 1, 1, '[{"points":20}]'],
          ["Zoë", 20, 2, 1, "[]"],
        ],
      );
      assert.deepEqual(db.query("SELECT pin FROM live_active").values(), [
        [replacement.body.pin],
      ]);
      finalPin = replacement.body.pin;

      for (let attempt = 0; attempt < 10; attempt++)
        assert.equal(
          (await login({ ...credentials, email: "unknown@example.test" }))
            .status,
          401,
        );
      const limited = await login(credentials);
      assert.equal(limited.status, 429);
      assert(Number(limited.retryAfter) > 0);
    });

    await withRustServer(databasePath, secret, async (base) => {
      const headers = {
        authorization: `Bearer ${await signTeacherToken(teacher)}`,
      };
      const active = await fetch(`${base}/api/games/active`, {
        headers,
        signal: AbortSignal.timeout(3000),
      });
      assert.equal((await active.json()).game.pin, finalPin);
      const close = await fetch(`${base}/api/games/${finalPin}`, {
        headers,
        method: "DELETE",
        signal: AbortSignal.timeout(3000),
      });
      assert.equal(close.status, 200);
      assert.deepEqual(await close.json(), { ok: true });
      const ended = await fetch(`${base}/api/games/active`, {
        headers,
        signal: AbortSignal.timeout(3000),
      });
      assert.deepEqual(await ended.json(), { game: null });
      assert.deepEqual(db.query("SELECT pin FROM live_active").values(), []);
      assert.deepEqual(db.query("PRAGMA foreign_key_check").all(), []);
    });
  } finally {
    db.close();
  }
} finally {
  await rm(temp, { force: true, recursive: true });
}
console.log("Rust teacher auth, lobby lifecycle, and host ownership verified.");

async function checkSocket(
  base: string,
  path: string,
  expected: "open" | "error",
) {
  const socket = new WebSocket(`${base.replace(/^http/, "ws")}${path}`);
  const timeout = AbortSignal.timeout(3000);
  try {
    const event = await new Promise<string>((resolve, reject) => {
      socket.addEventListener("open", () => resolve("open"), { once: true });
      socket.addEventListener("error", () => resolve("error"), { once: true });
      timeout.addEventListener("abort", () => reject(timeout.reason), {
        once: true,
      });
    });
    assert.equal(event, expected);
  } finally {
    if (
      socket.readyState === WebSocket.OPEN ||
      socket.readyState === WebSocket.CONNECTING
    )
      socket.close();
  }
}
