import { verify } from "@node-rs/argon2";
import assert from "node:assert/strict";
import { Database } from "./sqlite";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildLegacyFixture,
  fixturePassword,
  fixtureShareToken,
} from "./rust-legacy-fixture";
import { withRustServer } from "./rust-test-server";

const contract = JSON.parse(
  await readFile(
    new URL(
      "../docs/rust-migration/fixtures/bun-contract.json",
      import.meta.url,
    ),
    "utf8",
  ),
).rest;
const secret = "yahoot-rust-api-fixture-secret";
const quizId = "20000000-0000-4000-8000-000000000001";
const sessionId = "40000000-0000-4000-8000-000000000001";
const reportPath = `/api/sessions/${sessionId}/report`;
const sharePath = "/api/games/123456/share";
const publicPath = (token: string) => `/api/public/results/${token}`;
const tmp = await mkdtemp(join(tmpdir(), "yahoot-rust-api-"));

function client(base: string) {
  return async (
    path: string,
    status: number,
    {
      method = "GET",
      token,
      body,
    }: { method?: string; token?: string; body?: unknown } = {},
  ) => {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body:
        body === undefined
          ? undefined
          : typeof body === "string"
            ? body
            : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    const data = await response.json();
    assert.equal(response.headers.get("content-type"), "application/json");
    assert.equal(
      response.status,
      status,
      `${method} ${path}: ${JSON.stringify(data)}`,
    );
    return data;
  };
}

try {
  const { databasePath } = await buildLegacyFixture(join(tmp, "legacy"));
  const credentials = { email: "new@example.test", password: fixturePassword };
  let token = "";
  let newShare = "";

  await withRustServer(databasePath, secret, async (base) => {
    const request = client(base);
    assert.deepEqual(
      await request("/api/auth/register", 403, { method: "POST", body: "{" }),
      { error: "registration is closed on this server" },
    );
    const login = async (email: string) =>
      (
        await request("/api/auth/login", 200, {
          method: "POST",
          body: { email, password: fixturePassword },
        })
      ).token as string;
    token = await login("teacher@example.test");
    const other = await login("other@example.test");

    for (const [label, path, caller] of [
      ["quiz list with new JWT", "/api/quizzes", token],
      ["quiz detail with legacy JWT", `/api/quizzes/${quizId}`, token],
      ["quiz owned by another teacher", `/api/quizzes/${quizId}`, other],
      ["legacy sessions", "/api/sessions", token],
      ["legacy statistics", "/api/stats", token],
      ["legacy report", reportPath, token],
      ["private results", "/api/games/123456/results", token],
      [
        "private results owned by another teacher",
        "/api/games/123456/results",
        other,
      ],
      ["legacy share", publicPath(fixtureShareToken)],
    ] as const) {
      assert.deepEqual(
        await request(path, contract[label].status, { token: caller }),
        contract[label].body,
        label,
      );
    }
    for (const path of [
      "/api/quizzes",
      "/api/stats",
      "/api/sessions",
      reportPath,
      "/api/games/123456/results",
    ]) {
      assert.deepEqual(await request(path, 401), {
        error: "authentication required",
      });
    }
    assert.deepEqual(await request("/api/sessions", 200, { token: other }), {
      sessions: [],
    });
    assert.deepEqual(await request("/api/stats", 200, { token: other }), {
      quizzes: 0,
      gamesPlayed: 0,
      playerEntries: 0,
      biggestClass: 0,
      lastPlayed: null,
    });
    await request(reportPath, 404, { token: other });
    await request(sharePath, 404, { method: "POST", token: other });
    await request(sharePath, 404, { method: "DELETE", token: other });
    assert.deepEqual(await request(sharePath, 200, { method: "POST", token }), {
      token: fixtureShareToken,
    });
    assert.deepEqual(
      await request(sharePath, 200, { method: "DELETE", token }),
      { ok: true },
    );
    assert.deepEqual(
      await request(publicPath(fixtureShareToken), 404),
      contract["revoked share"].body,
    );
    const [first, second] = await Promise.all(
      [1, 2].map(() =>
        fetch(base + sharePath, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(5000),
        }),
      ),
    );
    assert(first && second);
    assert.deepEqual([first.status, second.status].sort(), [200, 201]);
    const firstPublication = await first.json();
    assert.deepEqual(await second.json(), firstPublication);
    newShare = firstPublication.token;
    assert.match(newShare, /^[A-Za-z0-9_-]{22}$/);
    assert.notEqual(newShare, fixtureShareToken);
    assert.deepEqual(
      await request(publicPath(newShare), 200),
      contract["legacy share"].body,
    );
    const report = await request(reportPath, 200, { token });
    assert.equal(report.session.shareToken, newShare);

    const valid = {
      title: "  Teacher's quiz  ",
      theme: { image: " /uploads/fixture.gif ", extra: true },
      defaultTimeLimitSeconds: 45,
      defaultMaxPoints: 2100,
      questions: [
        {
          prompt: " Pick one ",
          choices: [" A ", "B"],
          correctIndex: 0,
          ignored: true,
        },
        {
          kind: "true_false",
          prompt: "Video",
          choices: ["True", "False"],
          correctIndex: 1,
          media: {
            kind: "video",
            url: " https://www.YouTube.com/watch?v=%64Qw4w9WgXcQ ",
          },
          timeLimitSeconds: 5,
          maxPoints: 550,
        },
      ],
    };
    await request("/api/quizzes", 400, { method: "POST", token, body: "{" });
    for (const [index, input] of [
      {},
      { title: "", questions: [] },
      {
        title: "x",
        questions: [
          { ...valid.questions[0], choices: [false], correctIndex: 7 },
        ],
      },
      { ...valid, theme: { preset: "unknown", image: "file:///fixture" } },
      {
        ...valid,
        questions: [
          {
            ...valid.questions[1],
            timeLimitSeconds: 120.5,
            maxPoints: 99,
            media: {
              kind: "video",
              url: "https://video.example.test/file.mp4",
            },
          },
        ],
      },
      {
        ...valid,
        questions: [
          { ...valid.questions[1], choices: ["A", "B", "C"], correctIndex: 7 },
        ],
      },
    ].entries()) {
      const errors = [
        "Invalid input: expected string, received undefined; Invalid input: expected array, received undefined",
        "Too small: expected string to have >=1 characters; Too small: expected array to have >=1 items",
        "Invalid input: expected string, received boolean; Too small: expected array to have >=2 items",
        'Invalid option: expected one of "purple"|"midnight"|"sunset"|"forest"|"ocean"|"candy"; media url must be http(s) or an /uploads/ path',
        "paste a YouTube link; Invalid input: expected int, received number; Too small: expected number to be >=100",
        "correctIndex is outside the choices array; a true/false question must have exactly two choices",
      ][index];
      assert.deepEqual(
        await request("/api/quizzes", 422, {
          method: "POST",
          token,
          body: input,
        }),
        { error: `validation failed: ${errors}` },
      );
    }

    const { id } = await request("/api/quizzes", 201, {
      method: "POST",
      token,
      body: valid,
    });
    const path = `/api/quizzes/${id}`;
    const { quiz } = await request(path, 200, { token });
    const fields = {
      title: "Teacher's quiz",
      theme: { preset: "purple", image: "/uploads/fixture.gif" },
      defaultTimeLimitSeconds: 45,
      defaultMaxPoints: 2100,
    };
    const questions = [
      {
        kind: "multiple_choice",
        prompt: "Pick one",
        choices: ["A", "B"],
        correctIndex: 0,
        media: { kind: "none" },
        timeLimitSeconds: 20,
        maxPoints: 1000,
      },
      {
        kind: "true_false",
        prompt: "Video",
        choices: ["True", "False"],
        correctIndex: 1,
        media: {
          kind: "video",
          url: "https://www.YouTube.com/watch?v=%64Qw4w9WgXcQ",
        },
        timeLimitSeconds: 5,
        maxPoints: 550,
      },
    ];
    assert.deepEqual(quiz, {
      id,
      created_at: quiz.created_at,
      ...fields,
      questions: questions.map((question, position) => ({
        ...question,
        position,
        id: quiz.questions[position].id,
      })),
    });
    const list = await request("/api/quizzes", 200, { token });
    assert.deepEqual(list.quizzes[0], {
      id,
      created_at: quiz.created_at,
      updated_at: quiz.created_at,
      ...fields,
      question_count: 2,
    });
    await request(path, 404, { method: "PUT", token: other, body: valid });
    const edits = { title: "Edited", questions: [valid.questions[0]] };
    {
      using db = new Database(databasePath);
      db.run(`CREATE TRIGGER fixture_block_question BEFORE INSERT ON questions
        WHEN NEW.prompt = 'Pick one' BEGIN SELECT RAISE(ABORT, 'fixture quiz update failed'); END`);
      await request(path, 500, { method: "PUT", token, body: edits });
      assert.deepEqual((await request(path, 200, { token })).quiz, quiz);
      db.run("DROP TRIGGER fixture_block_question");
    }
    await request(path, 200, { method: "PUT", token, body: edits });
    const { quiz: edited } = await request(path, 200, { token });
    assert.equal(edited.created_at, quiz.created_at);
    assert.equal(edited.title, edits.title);
    assert.equal(edited.defaultTimeLimitSeconds, 20);
    assert.equal(edited.questions.length, 1);
    assert.notEqual(edited.questions[0].id, quiz.questions[0]?.id);

    const { pin } = await request("/api/games", 201, {
      method: "POST",
      token,
      body: { quizId: id },
    });
    await request(`/api/games/${pin}/share`, 409, { method: "POST", token });
    assert.deepEqual(
      await request(`/api/games/${pin}/results`, 200, { token }),
      {
        status: "lobby",
        endedAt: null,
        results: [],
      },
    );
    await request(path, 404, { method: "DELETE", token: other });
    await request(path, 409, { method: "DELETE", token });
    await request(`/api/games/${pin}`, 200, { method: "DELETE", token });
    await request(path, 200, { method: "DELETE", token });
    await request(path, 404, { token });

    await request(`/api/quizzes/${quizId}`, 200, {
      method: "PUT",
      token,
      body: edits,
    });
    const editedReport = await request(reportPath, 200, { token });
    assert.deepEqual(
      editedReport.questions,
      report.questions.map((question: object) => ({
        ...question,
        prompt: "Question 1 (since edited or removed)",
        kind: null,
      })),
    );
    assert.equal((await request(publicPath(newShare), 200)).questionCount, 1);
  });

  await withRustServer(
    databasePath,
    secret,
    async (base) => {
      const request = client(base);
      const published = await request(publicPath(newShare), 200);
      assert.equal(published.quizTitle, "Edited");
      assert.deepEqual(
        published.players,
        contract["legacy share"].body.players,
      );
      await request(sharePath, 200, { method: "DELETE", token });
      await request(publicPath(newShare), 404);

      await request("/api/auth/register", 422, {
        method: "POST",
        body: { email: "bad", password: "short" },
      });
      const { token: registered, teacher } = await request(
        "/api/auth/register",
        201,
        { method: "POST", body: credentials },
      );
      assert.equal(teacher.email, credentials.email);
      await request("/api/auth/register", 409, {
        method: "POST",
        body: credentials,
      });
      assert.deepEqual(
        await request("/api/quizzes", 200, { token: registered }),
        { quizzes: [] },
      );
      assert.deepEqual(
        (
          await request("/api/auth/login", 200, {
            method: "POST",
            body: credentials,
          })
        ).teacher,
        teacher,
      );
      using db = new Database(databasePath, { readonly: true });
      const row = db
        .query<{ password_hash: string }, [string]>(
          "SELECT password_hash FROM teachers WHERE id = ?",
        )
        .get(teacher.id);
      assert(row);
      assert(await verify(row.password_hash, credentials.password));
    },
    true,
  );
  console.log(
    "Rust teacher and public APIs verified against the Bun contract and legacy fixture.",
  );
} finally {
  await rm(tmp, { recursive: true, force: true });
}
