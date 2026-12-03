import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import { Database } from "./sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "./rust-game-fixture";
import { buildLegacyFixture, fixturePassword } from "./rust-legacy-fixture";
import { withRustServer } from "./rust-test-server";

const quizId = "20000000-0000-4000-8000-000000000001";
const teacherId = "10000000-0000-4000-8000-000000000001";
const secret = "yahoot-rust-recovery-fixture-secret";
const tmp = await mkdtemp(join(tmpdir(), "yahoot-rust-recovery-"));

try {
  const { databasePath } = await buildLegacyFixture(join(tmp, "legacy"));
  using db = new Database(databasePath);
  let token = "";
  let pin = "";
  let sessionId = "";
  let question: { id: string; startsAt: number; deadline: number } | undefined;
  const playerIds: string[] = [];
  const headers = () => ({
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  });
  const phase = (pin: string) =>
    db
      .query(
        "SELECT json_extract(snapshot, '$.state') AS state FROM live_games WHERE pin = ?",
      )
      .get(pin);
  const scores = (pin: string) =>
    db
      .query(
        `SELECT p.nickname, coalesce(s.score, 0) AS score, coalesce(s.correct_count, 0) AS correctCount,
            coalesce(l.entries, '[]') AS entries
     FROM live_players p LEFT JOIN live_scores s USING (pin, player_id)
     LEFT JOIN live_log l USING (pin, player_id)
     WHERE p.pin = ? ORDER BY p.nickname`,
      )
      .all(pin);
  const results = () =>
    db
      .query(
        "SELECT * FROM game_results WHERE session_id = ? ORDER BY final_rank",
      )
      .all(sessionId);

  await withRustServer(databasePath, secret, async (base, crash) => {
    const login = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({
        email: "teacher@example.test",
        password: fixturePassword,
      }),
    });
    assert.equal(login.status, 200);
    ({ token } = await login.json());
    const create = await fetch(`${base}/api/games`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ quizId }),
    });
    assert.equal(create.status, 201);
    ({ pin, sessionId } = await create.json());

    const host = connect(base, pin, "host", token);
    const players = [];
    await host.next("STATE_SNAPSHOT");
    for (const nickname of ["Alice", "Bob", "Carol"]) {
      const player = connect(base, pin, "player");
      await player.next("STATE_SNAPSHOT");
      players.push(player);
      player.send({ type: "PLAYER_JOIN", pin, nickname });
      for (const client of [host, ...players])
        await client.next("PLAYER_JOINED");
      const { you } = await player.next("STATE_SNAPSHOT");
      assert(you);
      playerIds.push(you.playerId);
    }
    host.send({ type: "HOST_START_QUESTION", pin });
    ({ question } = await host.next("QUESTION_SHOWN"));
    for (const player of players) await player.next("QUESTION_SHOWN");
    await sleep(Math.max(0, question.startsAt - Date.now() + 10));

    const [alice, bob] = players;
    const answer = {
      type: "PLAYER_ANSWER",
      questionId: question.id,
      choiceIndex: 0,
    } as const;
    assert(alice && bob);
    alice.send(answer);
    host.send({ type: "HOST_NEXT", pin });
    bob.send({ ...answer, choiceIndex: 1 });
    await Promise.all([
      alice.next("ANSWER_ACCEPTED"),
      bob.next("ANSWER_ACCEPTED"),
    ]);
    assert.equal((await host.next("ANSWER_COUNT")).count, 1);
    assert.equal((await host.next("ANSWER_COUNT")).count, 2);
    await crash();
  });

  assert(question);
  const original = question;
  const [aliceId, bobId, carolId] = playerIds;
  assert(aliceId && bobId && carolId);
  assert.deepEqual(phase(pin), { state: "QUESTION_ACTIVE" });
  assert.deepEqual(
    db
      .query("SELECT count(*) AS count FROM live_answers WHERE pin = ?")
      .get(pin),
    { count: 2 },
  );
  for (const table of ["live_scores", "live_log", "live_scored"]) {
    assert.equal(
      db.query(`SELECT 1 FROM ${table} WHERE pin = ?`).get(pin),
      null,
    );
  }

  const reopen = async (base: string, playerId: string) => {
    const player = connect(base, pin, "player");
    await player.next("STATE_SNAPSHOT");
    player.send({ type: "PLAYER_REJOIN", pin, playerId });
    const snapshot = await player.next("STATE_SNAPSHOT");
    assert.equal(snapshot.you?.playerId, playerId);
    return { player, snapshot };
  };
  let points = 0;
  await withRustServer(databasePath, secret, async (base, crash) => {
    const host = connect(base, pin, "host", token);
    assert.equal((await host.next("STATE_SNAPSHOT")).state, "QUESTION_ACTIVE");
    const { player, snapshot } = await reopen(base, aliceId);
    assert.equal(snapshot.answered, true);
    assert.equal(snapshot.you?.score, 0);
    assert.deepEqual(snapshot.question, original);
    assert.equal(snapshot.reveal, null);
    assert(!("correctIndex" in snapshot.question));
    const { player: waiting, snapshot: waitingSnapshot } = await reopen(
      base,
      carolId,
    );
    assert.equal(waitingSnapshot.answered, false);

    player.send({
      type: "PLAYER_ANSWER",
      questionId: original.id,
      choiceIndex: 0,
    });
    assert.equal(
      (await player.next("ANSWER_REJECTED")).reason,
      "already_answered",
    );
    while (Date.now() < original.deadline) {
      await sleep(original.deadline - Date.now());
    }
    host.send({ type: "HOST_START_QUESTION", pin });
    waiting.send({
      type: "PLAYER_ANSWER",
      questionId: original.id,
      choiceIndex: 0,
    });
    const outcome = await player.next("ANSWER_RESULT");
    const accepted = db
      .query<{ answered_at: number }, [string, string]>(
        "SELECT answered_at FROM live_answers WHERE pin = ? AND player_id = ?",
      )
      .get(pin, aliceId);
    assert(accepted);
    points = Math.round(1000 - (accepted.answered_at - original.startsAt) / 10);
    assert.equal(outcome.pointsAwarded, points);
    assert.equal(outcome.totalScore, points);
    for (const client of [host, player]) {
      assert.deepEqual((await client.next("QUESTION_CLOSED")).tally, [1, 1]);
    }
    // The deadline and socket can enqueue their work in either order.
    const waitUntil = Date.now() + 8000;
    while (waiting.raw.length < 4 && Date.now() < waitUntil) {
      await sleep(5);
    }
    assert.deepEqual(
      new Set(waiting.raw.slice(2)),
      new Set([
        {
          type: "QUESTION_CLOSED",
          questionId: original.id,
          correctIndex: 0,
          tally: [1, 1],
        },
        { type: "ANSWER_REJECTED", questionId: original.id, reason: "closed" },
      ]),
    );
    await crash();
  });

  const beforeFinish = scores(pin);
  assert.deepEqual(phase(pin), { state: "REVEAL" });
  assert.deepEqual(beforeFinish, [
    {
      nickname: "Alice",
      score: points,
      correctCount: 1,
      entries: JSON.stringify([
        { choiceIndex: 0, correct: true, points, questionId: original.id },
      ]),
    },
    {
      nickname: "Bob",
      score: 0,
      correctCount: 0,
      entries: JSON.stringify([
        { choiceIndex: 1, correct: false, points: 0, questionId: original.id },
      ]),
    },
    { nickname: "Carol", score: 0, correctCount: 0, entries: "[]" },
  ]);
  assert.deepEqual(
    db.query("SELECT question_index FROM live_scored WHERE pin = ?").all(pin),
    [{ question_index: 0 }],
  );

  await withRustServer(databasePath, secret, async (base) => {
    const host = connect(base, pin, "host", token);
    const hostSnapshot = await host.next("STATE_SNAPSHOT");
    assert.equal(hostSnapshot.state, "REVEAL");
    assert.deepEqual(hostSnapshot.reveal?.tally, [1, 1]);
    assert.deepEqual(hostSnapshot.question, original);
    const { snapshot } = await reopen(base, aliceId);
    assert.equal(snapshot.answered, true);
    assert.equal(snapshot.you?.score, points);
    assert.deepEqual(snapshot.reveal, hostSnapshot.reveal);
    assert.deepEqual(scores(pin), beforeFinish);

    host.send({ type: "HOST_NEXT", pin });
    await host.next("LEADERBOARD");
    host.send({ type: "HOST_NEXT", pin });
    host.send({ type: "HOST_NEXT", pin });
    await host.next("GAME_ENDED");
  });
  const durable = results() as Array<{
    nickname: string;
    final_score: number;
    correct_count: number;
    answers: string;
  }>;
  assert.deepEqual(
    durable.map((row) => ({
      nickname: row.nickname,
      score: row.final_score,
      correctCount: row.correct_count,
      entries: row.answers,
    })),
    beforeFinish,
  );
  assert.equal(phase(pin), null);

  // Model both Bun interruption points, including a score that has no log entry yet.
  const legacyPins = ["543211", "543212"];
  const askedAt = Date.now() - 6000;
  const oldEntry = {
    questionId: "prior",
    choiceIndex: 0,
    correct: true,
    points: 600,
  };
  const newEntry = {
    questionId: original.id,
    choiceIndex: 0,
    correct: true,
    points: 750,
  };
  for (const [index, legacyPin] of legacyPins.entries()) {
    const legacySession = `legacy-interrupted-${index}`;
    db.transaction(() => {
      db.run(
        `INSERT INTO game_sessions (id, quiz_id, host_teacher_id, pin, status, created_at)
         VALUES (?, ?, ?, ?, 'active', '2024-01-01T08:00:00.000Z')`,
        [legacySession, quizId, teacherId, legacyPin],
      );
      const fixtureQuestion = {
        kind: "multiple_choice",
        prompt: "Pick A",
        media: { kind: "none" },
        choices: ["A", "B"],
        correctIndex: 0,
        timeLimitSeconds: 5,
        maxPoints: 1000,
      };
      db.run("INSERT INTO live_games VALUES (?, ?, ?)", [
        legacyPin,
        JSON.stringify({
          pin: legacyPin,
          sessionId: legacySession,
          quizId,
          quizTitle: "Legacy",
          state: index === 0 ? "QUESTION_ACTIVE" : "ANSWERS_LOCKED",
          questionIndex: 1,
          totalQuestions: 2,
          questions: [
            { id: "prior", ...fixtureQuestion },
            { id: original.id, ...fixtureQuestion },
          ],
          current: {
            index: 1,
            questionId: original.id,
            askedAt,
            deadline: askedAt + 5000,
          },
        }),
        Date.now(),
      ]);
      db.run("INSERT INTO live_scored VALUES (?, 0), (?, 1)", [
        legacyPin,
        legacyPin,
      ]);
      for (const [id, nickname] of [
        [aliceId, "Alice"],
        [bobId, "Bob"],
      ] as const) {
        db.run("INSERT INTO live_players VALUES (?, ?, ?, '🦊', ?)", [
          legacyPin,
          id,
          nickname,
          askedAt,
        ]);
        db.run("INSERT INTO live_answers VALUES (?, 1, ?, 0, ?)", [
          legacyPin,
          id,
          askedAt + 2500,
        ]);
        db.run("INSERT INTO live_scores VALUES (?, ?, ?, ?)", [
          legacyPin,
          id,
          index === 0 ? 600 : 1350,
          index === 0 ? 1 : 2,
        ]);
        db.run("INSERT INTO live_log VALUES (?, ?, ?)", [
          legacyPin,
          id,
          JSON.stringify(
            index === 1 && nickname === "Alice"
              ? [oldEntry, newEntry]
              : [oldEntry],
          ),
        ]);
      }
    });
  }

  const verifyLegacy = async (base: string) => {
    for (const legacyPin of legacyPins) {
      const host = connect(base, legacyPin, "host", token);
      const recovered = await host.next("STATE_SNAPSHOT");
      assert.equal(recovered.state, "REVEAL");
      assert.deepEqual(recovered.reveal?.tally, [2, 0]);
      assert.deepEqual(
        scores(legacyPin).map((raw) => {
          const row = raw as {
            nickname: string;
            score: number;
            correctCount: number;
            entries: string;
          };
          return { ...row, entries: JSON.parse(row.entries) };
        }),
        ["Alice", "Bob"].map((nickname) => ({
          nickname,
          score: 1350,
          correctCount: 2,
          entries: [oldEntry, newEntry],
        })),
      );
      assert.deepEqual(
        db
          .query(
            "SELECT question_index FROM live_scored WHERE pin = ? ORDER BY question_index",
          )
          .all(legacyPin),
        [{ question_index: 0 }, { question_index: 1 }],
      );
      host.ws.close();
    }
  };
  await withRustServer(databasePath, secret, async (base) => {
    const retry = await fetch(`${base}/api/games/${pin}`, {
      method: "DELETE",
      headers: headers(),
    });
    assert.equal(retry.status, 404);
    assert.deepEqual(results(), durable);
    assert.deepEqual(
      db.query("SELECT status FROM game_sessions WHERE id = ?").get(sessionId),
      { status: "ended" },
    );
    await verifyLegacy(base);
  });
  await withRustServer(databasePath, secret, verifyLegacy);
  assert.deepEqual(db.query("PRAGMA integrity_check").get(), {
    integrity_check: "ok",
  });
  console.log(
    "Rust restart, scoring, finish retries, and legacy recovery verified.",
  );
} finally {
  await rm(tmp, { recursive: true, force: true });
}
