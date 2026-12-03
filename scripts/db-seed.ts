/**
 * Dev seed: one teacher + one demo quiz so you can host a game immediately.
 *
 *   pnpm db:seed
 *
 * Login: demo@example.com / demo1234
 */
import { hash } from "@node-rs/argon2";
import { resolve } from "node:path";
import { root } from "./local-env";
import { Database } from "./sqlite";

const DEMO_EMAIL = "demo@example.com";
const DEMO_PASSWORD = "demo1234";

const QUIZ = {
  title: "Demo Quiz — General Knowledge",
  defaultTimeLimitSeconds: 20,
  defaultMaxPoints: 1000,
  theme: { preset: "midnight" },
  questions: [
    {
      kind: "multiple_choice",
      prompt: "What is the capital of Australia?",
      media: { kind: "none" },
      choices: ["Sydney", "Canberra", "Melbourne", "Perth"],
      correct_index: 1,
      time_limit_seconds: 20,
      max_points: 1000,
    },
    {
      kind: "true_false",
      prompt:
        "The Great Wall of China is visible from the Moon with the naked eye.",
      media: { kind: "none" },
      choices: ["True", "False"],
      correct_index: 1,
      time_limit_seconds: 15,
      max_points: 1000,
    },
    {
      kind: "multiple_choice",
      prompt: "Which planet is this?",
      media: {
        kind: "image",
        url: "https://upload.wikimedia.org/wikipedia/commons/0/02/OSIRIS_Mars_true_color.jpg",
      },
      choices: ["Venus", "Jupiter", "Mars", "Mercury"],
      correct_index: 2,
      time_limit_seconds: 15,
      max_points: 1000,
    },
    {
      kind: "multiple_choice",
      prompt: "Watch the clip — which language runs this server?",
      media: {
        kind: "video",
        url: "https://www.youtube.com/watch?v=BsnCpESUEqM",
      },
      choices: ["JavaScript", "TypeScript", "Rust", "Python"],
      correct_index: 2,
      time_limit_seconds: 20,
      max_points: 1000,
    },
  ],
};

if (process.env.NODE_ENV === "production") {
  throw new Error("Demo seeding is for development only.");
}
await import("./db-migrate");
using db = new Database(
  resolve(root, process.env.DATABASE_PATH ?? "data/yahoot.db"),
  { create: false },
);
const run = (sql: string, ...args: Array<string | number>) => db.run(sql, args);

const password_hash = await hash(DEMO_PASSWORD);
const now = new Date().toISOString();

const teacherId = db.transaction(() => {
  const existing = db
    .query<{ id: string }>("select id from teachers where email = ?")
    .get(DEMO_EMAIL);
  if (existing) {
    run(
      "update teachers set password_hash = ? where id = ?",
      password_hash,
      existing.id,
    );
    return existing.id;
  }
  const id = crypto.randomUUID();
  run(
    "insert into teachers (id, email, password_hash, created_at) values (?, ?, ?, ?)",
    id,
    DEMO_EMAIL,
    password_hash,
    now,
  );
  return id;
});

const quizId = db.transaction(() => {
  // Reuse the demo quiz row if it exists: past game_sessions reference it, and
  // deleting it would take their results with it.
  const existing = db
    .query<{ id: string }>(
      "select id from quizzes where teacher_id = ? and title = ?",
    )
    .get(teacherId, QUIZ.title);
  const id = existing?.id ?? crypto.randomUUID();

  if (existing) {
    run(
      `update quizzes set default_time_limit_seconds = ?, default_max_points = ?,
                          theme = ?, updated_at = ? where id = ?`,
      QUIZ.defaultTimeLimitSeconds,
      QUIZ.defaultMaxPoints,
      JSON.stringify(QUIZ.theme),
      now,
      id,
    );
  } else {
    run(
      `insert into quizzes (id, teacher_id, title, default_time_limit_seconds,
                            default_max_points, theme, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      teacherId,
      QUIZ.title,
      QUIZ.defaultTimeLimitSeconds,
      QUIZ.defaultMaxPoints,
      JSON.stringify(QUIZ.theme),
      now,
      now,
    );
  }

  run("delete from questions where quiz_id = ?", id);
  QUIZ.questions.forEach((q, position) => {
    run(
      `insert into questions (id, quiz_id, position, kind, prompt, media, choices,
                              correct_index, time_limit_seconds, max_points)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      crypto.randomUUID(),
      id,
      position,
      q.kind,
      q.prompt,
      JSON.stringify(q.media),
      JSON.stringify(q.choices),
      q.correct_index,
      q.time_limit_seconds,
      q.max_points,
    );
  });
  return id;
});

console.log(
  `seeded teacher ${DEMO_EMAIL} and quiz "${QUIZ.title}" (${quizId})`,
);
