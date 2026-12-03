import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import { Database } from "./sqlite";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, playFixtureGame } from "./rust-game-fixture";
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
const quizId = "20000000-0000-4000-8000-000000000001";
const tmp = await mkdtemp(join(tmpdir(), "yahoot-rust-game-"));

try {
  const { databasePath } = await buildLegacyFixture(join(tmp, "legacy"));
  await withRustServer(
    databasePath,
    "yahoot-rust-game-fixture-secret",
    async (base) => {
      const login = await fetch(`${base}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "teacher@example.test",
          password: fixturePassword,
        }),
      });
      assert.equal(login.status, 200);
      const { token } = await login.json();
      const headers = {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      };
      const create = async () => {
        const response = await fetch(`${base}/api/games`, {
          method: "POST",
          headers,
          body: JSON.stringify({ quizId }),
        });
        assert.equal(response.status, 201);
        return (await response.json()) as { pin: string; sessionId: string };
      };
      const game = await create();
      const played = await playFixtureGame(
        base,
        databasePath,
        game.pin,
        token,
        true,
      );
      const { loginToken: _loginToken, ...wire } = contract.wire;
      assert.deepEqual(
        JSON.parse(JSON.stringify(played.wire, played.normalize)),
        wire,
      );

      const db = new Database(databasePath, { readonly: true });
      try {
        const status = db
          .query("SELECT status FROM game_sessions WHERE id = ?")
          .get(game.sessionId);
        assert.deepEqual(status, { status: "ended" });
        const rows = db
          .query(
            "SELECT nickname, final_score, final_rank, correct_count, answers FROM game_results WHERE session_id = ? ORDER BY final_rank",
          )
          .all(game.sessionId);
        assert.deepEqual(
          rows.map((raw) => {
            const row = raw as { final_score: number; answers: string };
            return { ...row, answers: JSON.parse(row.answers) };
          }),
          [
            {
              nickname: "Alex",
              final_score: played.outcome.pointsAwarded,
              final_rank: 1,
              correct_count: 1,
              answers: [
                {
                  questionId: played.question.id,
                  choiceIndex: 0,
                  correct: true,
                  points: played.outcome.pointsAwarded,
                },
              ],
            },
            ...["Blair", "Cameron"].map((nickname, index) => ({
              nickname,
              final_score: 0,
              final_rank: index + 2,
              correct_count: 0,
              answers: [
                {
                  questionId: played.question.id,
                  choiceIndex: 1,
                  correct: false,
                  points: 0,
                },
              ],
            })),
          ],
        );
        for (const table of [
          "live_games",
          "live_active",
          "live_players",
          "live_answers",
          "live_scores",
          "live_log",
          "live_prev_ranks",
          "live_scored",
        ]) {
          assert.equal(
            db.query(`SELECT 1 FROM ${table} WHERE pin = ?`).get(game.pin),
            null,
          );
        }
      } finally {
        db.close();
      }

      // Keep one player unanswered so the deadline drives the reveal.
      const { pin } = await create();
      const host = connect(base, pin, "host", token);
      const player = connect(base, pin, "player");
      const other = connect(base, pin, "player");
      const sockets = [host, player, other];
      try {
        for (const client of sockets) await client.next("STATE_SNAPSHOT");
        player.send({ type: "PLAYER_JOIN", pin, nickname: "Timer" });
        const joined = await host.next("PLAYER_JOINED");
        await player.next("PLAYER_JOINED");
        await other.next("PLAYER_JOINED");
        const { you } = await player.next("STATE_SNAPSHOT");
        assert(you);
        other.send({ type: "PLAYER_REJOIN", pin, playerId: joined.playerId });
        assert.equal(
          (await other.next("ERROR")).message,
          "unknown player — rejoin failed",
        );
        other.send({ type: "PLAYER_JOIN", pin, nickname: "Waiting" });
        for (const client of sockets) await client.next("PLAYER_JOINED");
        await other.next("STATE_SNAPSHOT");

        player.send({ type: "PLAYER_REACT", emoji: "🔥" });
        for (const client of sockets)
          assert.equal((await client.next("REACTION")).from, "Timer");
        player.send({ type: "HOST_START_QUESTION", pin });
        host.send({ type: "HOST_START_QUESTION", pin });
        const { question } = await host.next("QUESTION_SHOWN");
        await player.next("QUESTION_SHOWN");
        await other.next("QUESTION_SHOWN");
        const resume = connect(base, pin, "player");
        sockets.push(resume);
        const active = await resume.next("STATE_SNAPSHOT");
        assert.equal(active.reveal, null);
        assert(!("correctIndex" in active.question!));
        await sleep(Math.max(0, question.startsAt - Date.now() + 15));

        const answer = {
          type: "PLAYER_ANSWER",
          questionId: question.id,
          choiceIndex: 0,
        } as const;
        player.send({ ...answer, choiceIndex: 2 });
        assert.equal((await player.next("ERROR")).message, "invalid choice");
        player.send(answer);
        await player.next("ANSWER_ACCEPTED");
        await host.next("ANSWER_COUNT");
        resume.send({ type: "PLAYER_REJOIN", pin, playerId: you.playerId });
        assert.equal((await resume.next("STATE_SNAPSHOT")).answered, true);
        const outcome = await player.next("ANSWER_RESULT");
        assert.deepEqual(await resume.next("ANSWER_RESULT"), outcome);
        for (const client of sockets) {
          const reveal = await client.next("QUESTION_CLOSED");
          assert.deepEqual(reveal.tally, [1, 0]);
          assert(Date.now() >= question.deadline);
        }
        other.send(answer);
        assert.equal((await other.next("ANSWER_REJECTED")).reason, "closed");
        const reopenedHost = connect(base, pin, "host", token);
        sockets.push(reopenedHost);
        const snapshot = await reopenedHost.next("STATE_SNAPSHOT");
        assert.equal(snapshot.state, "REVEAL");
        assert.deepEqual(snapshot.reveal?.tally, [1, 0]);
        assert.deepEqual(snapshot.question, question);

        const close = await fetch(`${base}/api/games/${pin}`, {
          method: "DELETE",
          headers,
        });
        assert.equal(close.status, 200);
        for (const client of sockets) await client.next("GAME_ENDED");
      } finally {
        for (const client of sockets) client.ws.close();
      }
    },
  );
  console.log("Rust game fixture verified against the Bun wire recording.");
} finally {
  await rm(tmp, { recursive: true, force: true });
}
