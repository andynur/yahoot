/**
 * REST routes — thin. Auth, quiz CRUD, "create game" (mints a PIN + seeds the
 * live session), and results lookup. All game *play* happens over WebSocket.
 */
import { DEFAULT_AVATAR, DEFAULT_THEME } from "@shared/protocol";
import { all, db, fromJson, get, nowIso, run, tx } from "../db/db";
import { env } from "../env";
import { logWarn } from "../log";
import { opsMonitor } from "../monitor";
import { clearOpsSessionCookie, createOpsSessionCookie } from "../ops-auth";
import { signTeacherToken } from "../auth/jwt";
import * as engine from "../game/engine";
import type { EngineQuestion } from "../game/types";
import { generatePin } from "../pin";
import {
  clientKey,
  isThrottled,
  recordFailure,
  recordSuccess,
  retryAfterSeconds,
} from "./ratelimit";
import {
  HttpError,
  json,
  parseBody,
  requireOps,
  requireTeacher,
  route,
} from "./respond";
import {
  CreateGameInput,
  Credentials,
  OpsCredentials,
  QuizInput,
} from "./schemas";
import type { QuestionInput } from "./schemas";
import { uploadRoutes } from "./uploads";

/** SQLite surfaces a PIN collision on the partial unique index as this error. */
function isUniqueViolation(err: unknown): boolean {
  return String((err as Error)?.message ?? "").includes("UNIQUE constraint");
}

function toEngineQuestions(rows: any[]): EngineQuestion[] {
  return rows.map((q) => ({
    id: q.id,
    kind: q.kind,
    prompt: q.prompt,
    media: fromJson(q.media, { kind: "none" as const }),
    choices: fromJson<string[]>(q.choices, []),
    correctIndex: q.correct_index,
    timeLimitSeconds: q.time_limit_seconds,
    maxPoints: q.max_points,
  }));
}

/** Insert one authored question. JSON columns are TEXT in SQLite. */
function insertQuestion(quizId: string, q: QuestionInput, position: number) {
  run(
    `insert into questions (id, quiz_id, position, kind, prompt, media, choices,
                            correct_index, time_limit_seconds, max_points)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    crypto.randomUUID(),
    quizId,
    position,
    q.kind,
    q.prompt,
    JSON.stringify(q.media),
    JSON.stringify(q.choices),
    q.correctIndex,
    q.timeLimitSeconds,
    q.maxPoints,
  );
}

// --- auth ------------------------------------------------------------------

const register = route(async (req) => {
  // The real boundary. Hiding the form only removes the button; this removes
  // the account, however the request was made.
  if (!env.ALLOW_REGISTRATION)
    throw new HttpError(403, "registration is closed on this server");

  const { email, password } = await parseBody(req, Credentials);
  if (get("select id from teachers where email = ?", email))
    throw new HttpError(409, "email already registered");

  const id = crypto.randomUUID();
  run(
    "insert into teachers (id, email, password_hash, created_at) values (?, ?, ?, ?)",
    id,
    email,
    await Bun.password.hash(password),
    nowIso(),
  );
  return json(
    { token: await signTeacherToken(id), teacher: { id, email } },
    201,
  );
});

const login = route(async (req, server) => {
  const key = clientKey(req, server?.requestIP(req)?.address ?? null);

  // Checked before the body is parsed and before the (deliberately slow)
  // password verify, so a spray costs this box almost nothing.
  if (isThrottled(key)) {
    const retryAfter = retryAfterSeconds(key);
    logWarn("login_throttled", { key, retryAfter });
    return new Response(
      JSON.stringify({ error: "too many attempts — try again later" }),
      {
        status: 429,
        headers: {
          "content-type": "application/json",
          "retry-after": String(retryAfter),
        },
      },
    );
  }

  const { email, password } = await parseBody(req, Credentials);
  const teacher = get<{ id: string; password_hash: string }>(
    "select id, password_hash from teachers where email = ?",
    email,
  );
  if (
    !teacher ||
    !(await Bun.password.verify(password, teacher.password_hash))
  ) {
    recordFailure(key);
    throw new HttpError(401, "invalid email or password");
  }
  recordSuccess(key);
  return json({
    token: await signTeacherToken(teacher.id),
    teacher: { id: teacher.id, email },
  });
});

// --- quiz CRUD ------------------------------------------------------------

const listQuizzes = route(async (req) => {
  const teacherId = await requireTeacher(req);
  const rows = all<any>(
    `select q.id, q.title, q.created_at, q.updated_at, q.theme,
            q.default_time_limit_seconds, q.default_max_points,
            count(qs.id) as question_count
     from quizzes q
     left join questions qs on qs.quiz_id = q.id
     where q.teacher_id = ?
     group by q.id
     order by q.created_at desc`,
    teacherId,
  );
  return json({
    quizzes: rows.map((q: any) => ({
      id: q.id,
      title: q.title,
      created_at: q.created_at,
      // Already on the table; the dashboard sorts and labels rows by it, so a
      // quiz edited this morning does not look like the one written in March.
      updated_at: q.updated_at,
      question_count: q.question_count,
      theme: fromJson(q.theme, DEFAULT_THEME),
      defaultTimeLimitSeconds: q.default_time_limit_seconds,
      defaultMaxPoints: q.default_max_points,
    })),
  });
});

const createQuiz = route(async (req) => {
  const teacherId = await requireTeacher(req);
  const data = await parseBody(req, QuizInput);

  const id = tx(() => {
    const quizId = crypto.randomUUID();
    const now = nowIso();
    run(
      `insert into quizzes (id, teacher_id, title, default_time_limit_seconds,
                            default_max_points, theme, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
      quizId,
      teacherId,
      data.title,
      data.defaultTimeLimitSeconds,
      data.defaultMaxPoints,
      JSON.stringify(data.theme),
      now,
      now,
    );
    data.questions.forEach((q, position) =>
      insertQuestion(quizId, q, position),
    );
    return quizId;
  });

  return json({ id }, 201);
});

const getQuiz = route<"/api/quizzes/:id">(async (req) => {
  const teacherId = await requireTeacher(req);
  const quiz = get<any>(
    `select id, title, created_at, theme,
            default_time_limit_seconds, default_max_points
     from quizzes where id = ? and teacher_id = ?`,
    req.params.id,
    teacherId,
  );
  if (!quiz) throw new HttpError(404, "quiz not found");

  const rows = all<any>(
    `select id, position, kind, prompt, media, choices, correct_index,
            time_limit_seconds, max_points
     from questions where quiz_id = ? order by position`,
    quiz.id,
  );
  const questions = rows.map((q: any) => ({
    id: q.id,
    position: q.position,
    kind: q.kind,
    prompt: q.prompt,
    media: fromJson(q.media, { kind: "none" as const }),
    choices: fromJson<string[]>(q.choices, []),
    correctIndex: q.correct_index,
    timeLimitSeconds: q.time_limit_seconds,
    maxPoints: q.max_points,
  }));
  return json({
    quiz: {
      id: quiz.id,
      title: quiz.title,
      created_at: quiz.created_at,
      theme: fromJson(quiz.theme, DEFAULT_THEME),
      defaultTimeLimitSeconds: quiz.default_time_limit_seconds,
      defaultMaxPoints: quiz.default_max_points,
      questions,
    },
  });
});

const updateQuiz = route<"/api/quizzes/:id">(async (req) => {
  const teacherId = await requireTeacher(req);
  const data = await parseBody(req, QuizInput);

  tx(() => {
    const owned = get<{ id: string }>(
      "select id from quizzes where id = ? and teacher_id = ?",
      req.params.id,
      teacherId,
    );
    if (!owned) throw new HttpError(404, "quiz not found");

    run(
      `update quizzes set title = ?, default_time_limit_seconds = ?,
                          default_max_points = ?, theme = ?, updated_at = ?
       where id = ?`,
      data.title,
      data.defaultTimeLimitSeconds,
      data.defaultMaxPoints,
      JSON.stringify(data.theme),
      nowIso(),
      owned.id,
    );
    run("delete from questions where quiz_id = ?", owned.id);
    data.questions.forEach((q, position) =>
      insertQuestion(owned.id, q, position),
    );
  });

  return json({ ok: true });
});

const deleteQuiz = route<"/api/quizzes/:id">(async (req) => {
  const teacherId = await requireTeacher(req);

  // Deleting cascades to this quiz's past sessions and their saved results, so
  // never pull it out from under a game that is still being played.
  const live = get<{ pin: string }>(
    "select pin from game_sessions where quiz_id = ? and status <> 'ended'",
    req.params.id,
  );
  if (live)
    throw new HttpError(
      409,
      `game ${live.pin} is still running — finish it before deleting this quiz`,
    );

  const deleted = run(
    "delete from quizzes where id = ? and teacher_id = ?",
    req.params.id,
    teacherId,
  );
  if (deleted === 0) throw new HttpError(404, "quiz not found");
  return json({ ok: true });
});

// --- games ---------------------------------------------------------------

/**
 * The teacher's game that is still running, if there is one.
 *
 * A session only counts as live while its `live_*` state exists — a row left
 * open in `game_sessions` with nothing behind it is an orphan the boot sweep
 * has yet to close, and resuming into it would hand the host an empty room.
 */
function liveSessionOf(
  teacherId: string,
): { id: string; pin: string; quizId: string } | null {
  const row = get<any>(
    `select s.id, s.pin, s.quiz_id from game_sessions s
       join live_games g on g.pin = s.pin
      where s.host_teacher_id = ? and s.status <> 'ended'
      order by s.created_at desc limit 1`,
    teacherId,
  );
  return row ? { id: row.id, pin: row.pin, quizId: row.quiz_id } : null;
}

function quizOf(quizId: string, teacherId: string) {
  const quiz = get<any>(
    "select id, title, theme from quizzes where id = ? and teacher_id = ?",
    quizId,
    teacherId,
  );
  if (!quiz) throw new HttpError(404, "quiz not found");
  return quiz;
}

/**
 * The session this teacher is hosting right now, or `null`.
 *
 * This is what makes a refresh survivable: the host page holds the PIN in React
 * state only, so reloading the tab used to drop the teacher back to the
 * dashboard, where hosting again minted a *new* PIN — the class was left staring
 * at a number that no longer existed, and the old session stayed open forever.
 * The server knows which game is live, so the client asks instead of remembering.
 */
const activeGame = route(async (req) => {
  const teacherId = await requireTeacher(req);
  const live = liveSessionOf(teacherId);
  if (!live) return json({ game: null });

  const quiz = get<any>(
    "select id, title, theme from quizzes where id = ?",
    live.quizId,
  );
  return json({
    game: {
      pin: live.pin,
      sessionId: live.id,
      quizTitle: quiz?.title ?? "Quiz",
      theme: fromJson(quiz?.theme, DEFAULT_THEME),
    },
  });
});

const createGame = route(async (req) => {
  const teacherId = await requireTeacher(req);
  const { quizId } = await parseBody(req, CreateGameInput);

  const quiz = quizOf(quizId, teacherId);

  /*
   * One live game per teacher — they have one projector.
   *
   * Hosting the quiz that is already running resumes it rather than minting a
   * second PIN; hosting a different one closes the first, so an abandoned lobby
   * cannot accumulate. Without this, every stray click left another session open
   * and another PIN reserved by the partial unique index.
   */
  const live = liveSessionOf(teacherId);
  if (live) {
    if (live.quizId === quiz.id) {
      return json({
        pin: live.pin,
        sessionId: live.id,
        quizTitle: quiz.title,
        theme: fromJson(quiz.theme, DEFAULT_THEME),
        resumed: true,
      });
    }
    await engine.endGame(live.pin);
  }

  const questionRows = all<any>(
    `select id, kind, prompt, media, choices, correct_index,
            time_limit_seconds, max_points
     from questions where quiz_id = ? order by position`,
    quiz.id,
  );
  if (!questionRows.length)
    throw new HttpError(422, "this quiz has no questions");

  let session: { id: string; pin: string } | undefined;
  for (let attempt = 0; attempt < 5 && !session; attempt++) {
    const pin = generatePin();
    try {
      const id = crypto.randomUUID();
      run(
        `insert into game_sessions (id, quiz_id, host_teacher_id, pin, status, created_at)
         values (?, ?, ?, ?, 'lobby', ?)`,
        id,
        quiz.id,
        teacherId,
        pin,
        nowIso(),
      );
      session = { id, pin };
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
    }
  }
  if (!session)
    throw new HttpError(503, "could not allocate a free game PIN, try again");

  await engine.createSession({
    sessionId: session.id,
    pin: session.pin,
    quizId: quiz.id,
    quizTitle: quiz.title,
    theme: fromJson(quiz.theme, DEFAULT_THEME),
    questions: toEngineQuestions(questionRows),
  });

  return json(
    {
      pin: session.pin,
      sessionId: session.id,
      quizTitle: quiz.title,
      theme: fromJson(quiz.theme, DEFAULT_THEME),
    },
    201,
  );
});

/**
 * End the game now, from outside the state machine.
 *
 * The machine has no LOBBY -> ENDED edge — a game ends by being played to the
 * last question — which left a teacher who opened a lobby by mistake with no way
 * out at all once the host page started resuming into it on load. This is that
 * way out: same `endGame` as the last question, so whatever was played is still
 * written to the results.
 */
const closeGame = route<"/api/games/:pin">(async (req) => {
  const teacherId = await requireTeacher(req);
  const pin = req.params.pin;
  const session = get<any>(
    `select id from game_sessions
      where pin = ? and host_teacher_id = ? and status <> 'ended'`,
    pin,
    teacherId,
  );
  if (!session) throw new HttpError(404, "no open game with that PIN");

  await engine.endGame(pin);
  return json({ ok: true });
});

const getResults = route<"/api/games/:pin/results">(async (req) => {
  // Scoped to the hosting teacher — a bare PIN is guessable, and results carry
  // every student's name and score.
  const teacherId = await requireTeacher(req);
  const session = get<any>(
    `select id, status, ended_at, quiz_id from game_sessions
     where pin = ? and host_teacher_id = ?
     order by created_at desc limit 1`,
    req.params.pin,
    teacherId,
  );
  if (!session) throw new HttpError(404, "no game with that PIN");

  const results = all<any>(
    `select player_id, nickname, final_score, final_rank, correct_count, answers
     from game_results where session_id = ? order by final_rank`,
    session.id,
  );
  return json({ status: session.status, endedAt: session.ended_at, results });
});

// --- public result links ----------------------------------------------------

/**
 * An unguessable, URL-safe handle for one finished session.
 *
 * 128 bits of randomness, so the link itself is the only credential the public
 * page needs — there is nothing to enumerate. Base64url because the token ends
 * up in a URL a teacher pastes into a chat app.
 */
function newShareToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString(
    "base64url",
  );
}

/** The session this teacher most recently hosted on that PIN. */
function ownedSession(pin: string, teacherId: string) {
  const session = get<any>(
    `select id, status, share_token from game_sessions
     where pin = ? and host_teacher_id = ?
     order by created_at desc limit 1`,
    pin,
    teacherId,
  );
  if (!session) throw new HttpError(404, "no game with that PIN");
  return session;
}

/**
 * Publish a finished game's results at a public link.
 *
 * Opt-in on purpose: results carry every student's nickname and score, so they
 * stay private until the teacher who ran the game asks for a link. Calling this
 * twice returns the same token, so a host who taps Share again does not
 * invalidate the link they already pasted somewhere.
 */
const createShareLink = route<"/api/games/:pin/share">(async (req) => {
  const teacherId = await requireTeacher(req);
  const session = ownedSession(req.params.pin, teacherId);
  if (session.status !== "ended")
    throw new HttpError(409, "the game has not finished yet");

  if (session.share_token) return json({ token: session.share_token });

  const token = newShareToken();
  run(
    "update game_sessions set share_token = ? where id = ?",
    token,
    session.id,
  );
  return json({ token }, 201);
});

/** Withdraw a published link. The old URL 404s immediately. */
const revokeShareLink = route<"/api/games/:pin/share">(async (req) => {
  const teacherId = await requireTeacher(req);
  const session = ownedSession(req.params.pin, teacherId);
  run("update game_sessions set share_token = null where id = ?", session.id);
  return json({ ok: true });
});

/**
 * The public result page's data. No authentication — the token is the capability.
 *
 * Deliberately omits `player_id`: it doubles as the rejoin credential during a
 * game, so it must never appear on a page anyone can open.
 */
const getPublicResults = route<"/api/public/results/:token">(async (req) => {
  const session = get<any>(
    `select gs.id, gs.ended_at, q.title as quiz_title, q.theme
     from game_sessions gs
     join quizzes q on q.id = gs.quiz_id
     where gs.share_token = ?`,
    req.params.token,
  );
  if (!session) throw new HttpError(404, "no shared result at this link");

  const rows = all<any>(
    `select nickname, avatar, final_score, final_rank, correct_count, answers
     from game_results where session_id = ? order by final_rank`,
    session.id,
  );

  // How many questions were actually played, counted from the answer logs —
  // the quiz may have been edited or deleted since the game ran.
  const played = new Set<string>();
  for (const row of rows)
    for (const a of fromJson<LoggedAnswer[]>(row.answers, []))
      played.add(a.questionId);

  return json({
    quizTitle: session.quiz_title,
    theme: fromJson(session.theme, DEFAULT_THEME),
    endedAt: session.ended_at,
    questionCount: played.size,
    players: rows.map((r: any) => ({
      nickname: r.nickname,
      // Rows written before avatars were persisted stored an empty string.
      avatar: r.avatar || DEFAULT_AVATAR,
      score: r.final_score,
      rank: r.final_rank,
      correctCount: r.correct_count,
    })),
  });
});

// --- reports ---------------------------------------------------------------

/** Past sessions this teacher hosted, newest first. */
/**
 * The teacher's running totals, for the dashboard.
 *
 * Aggregated in SQL rather than counted from `/api/sessions`, which stops at
 * the hundred most recent games — a teacher two terms in would quietly be shown
 * a total that had stopped moving. All four are indexed counts over one
 * teacher's rows, so this stays a millisecond as the table grows.
 */
const getStats = route(async (req) => {
  const teacherId = await requireTeacher(req);

  const row = get<any>(
    `select
       (select count(*) from quizzes where teacher_id = ?1)                as quizzes,
       (select count(*) from game_sessions
         where host_teacher_id = ?1 and status = 'ended')                  as games_played,
       (select count(*) from game_results gr
          join game_sessions gs on gs.id = gr.session_id
         where gs.host_teacher_id = ?1)                                    as player_entries,
       (select max(n) from (
          select count(*) as n from game_results gr
            join game_sessions gs on gs.id = gr.session_id
           where gs.host_teacher_id = ?1
           group by gr.session_id))                                        as biggest_class,
       (select max(gs.ended_at) from game_sessions gs
         where gs.host_teacher_id = ?1 and gs.status = 'ended')            as last_played`,
    teacherId,
  );

  return json({
    quizzes: row?.quizzes ?? 0,
    gamesPlayed: row?.games_played ?? 0,
    playerEntries: row?.player_entries ?? 0,
    biggestClass: row?.biggest_class ?? 0,
    lastPlayed: row?.last_played ?? null,
  });
});

const listSessions = route(async (req) => {
  const teacherId = await requireTeacher(req);
  const rows = all<any>(
    `select gs.id, gs.pin, gs.status, gs.created_at, gs.ended_at, gs.share_token,
            q.title as quiz_title,
            count(gr.id) as player_count,
            coalesce(max(gr.final_score), 0) as top_score
     from game_sessions gs
     join quizzes q on q.id = gs.quiz_id
     left join game_results gr on gr.session_id = gs.id
     where gs.host_teacher_id = ?
     group by gs.id, q.title
     order by gs.created_at desc
     limit 100`,
    teacherId,
  );
  return json({
    sessions: rows.map((r: any) => ({
      id: r.id,
      pin: r.pin,
      status: r.status,
      quizTitle: r.quiz_title,
      createdAt: r.created_at,
      endedAt: r.ended_at,
      playerCount: r.player_count,
      topScore: r.top_score,
      // Teacher-scoped, so the token is safe here — it is the key to a page
      // this teacher published themselves, and lets the reports list link
      // straight back to the podium.
      shareToken: r.share_token ?? null,
    })),
  });
});

interface LoggedAnswer {
  questionId: string;
  choiceIndex: number;
  correct: boolean;
  points: number;
}

/**
 * Full report for one session: final standings plus per-question difficulty.
 *
 * Stats are aggregated from each player's stored answer log rather than a
 * separate table — that log is written once at game end, so no extra
 * bookkeeping happens during play.
 */
const getSessionReport = route<"/api/sessions/:id/report">(async (req) => {
  const teacherId = await requireTeacher(req);

  const session = get<any>(
    `select gs.id, gs.pin, gs.status, gs.created_at, gs.ended_at, gs.quiz_id,
            gs.share_token, q.title as quiz_title
     from game_sessions gs
     join quizzes q on q.id = gs.quiz_id
     where gs.id = ? and gs.host_teacher_id = ?`,
    req.params.id,
    teacherId,
  );
  if (!session) throw new HttpError(404, "session not found");

  const results = all<any>(
    `select player_id, nickname, final_score, final_rank, correct_count, answers
     from game_results where session_id = ? order by final_rank`,
    session.id,
  );

  // Prompts for whatever questions still exist on the quiz.
  const questionRows = all<any>(
    `select id, position, prompt, kind, correct_index
     from questions where quiz_id = ? order by position`,
    session.quiz_id,
  );
  const promptById = new Map<string, any>(
    questionRows.map((q: any) => [q.id, q]),
  );

  // questionId -> tallies, in the order the questions were actually played
  const order: string[] = [];
  const stats = new Map<
    string,
    { answered: number; correct: number; totalPoints: number }
  >();

  for (const row of results) {
    const log = fromJson<LoggedAnswer[]>(row.answers, []);
    for (const a of log) {
      if (!stats.has(a.questionId)) {
        stats.set(a.questionId, { answered: 0, correct: 0, totalPoints: 0 });
        order.push(a.questionId);
      }
      const s = stats.get(a.questionId)!;
      s.answered++;
      if (a.correct) s.correct++;
      s.totalPoints += a.points;
    }
  }

  const questions = order.map((id, i) => {
    const s = stats.get(id)!;
    const q = promptById.get(id);
    return {
      questionId: id,
      index: i,
      // the quiz may have been edited since — fall back rather than 404
      prompt: q?.prompt ?? `Question ${i + 1} (since edited or removed)`,
      kind: q?.kind ?? null,
      answered: s.answered,
      correct: s.correct,
      correctPct: s.answered ? Math.round((s.correct / s.answered) * 100) : 0,
      averagePoints: s.answered ? Math.round(s.totalPoints / s.answered) : 0,
    };
  });

  return json({
    session: {
      id: session.id,
      pin: session.pin,
      status: session.status,
      quizTitle: session.quiz_title,
      createdAt: session.created_at,
      endedAt: session.ended_at,
      // Lets the report page show, and change, whether this podium is published
      // — the host may never have reached the podium screen to share it from.
      shareToken: session.share_token ?? null,
    },
    results: results.map((r: any) => ({
      playerId: r.player_id,
      nickname: r.nickname,
      score: r.final_score,
      rank: r.final_rank,
      correctCount: r.correct_count,
    })),
    questions,
  });
});

// --- health ----------------------------------------------------------------

/**
 * Real dependency probe — an uptime check that always returns ok is worse than
 * none. Returns 503 if the SQLite file is unreadable, so a monitor can see it.
 */
const health = route(async () => {
  const probe = async (name: string, fn: () => Promise<unknown>) => {
    const started = performance.now();
    try {
      await fn();
      return { name, ok: true, ms: Math.round(performance.now() - started) };
    } catch (err) {
      return {
        name,
        ok: false,
        ms: Math.round(performance.now() - started),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const checks = await Promise.all([
    probe("sqlite", async () => get("select 1 as ok")),
  ]);

  const ok = checks.every((c) => c.ok);
  if (!ok) logWarn("health_degraded", { checks });

  return json(
    { ok, uptimeSeconds: Math.round(process.uptime()), checks },
    ok ? 200 : 503,
  );
});

// --- operations ------------------------------------------------------------

/**
 * Private, read-only app metrics. It uses its own signed cookie, never teacher
 * auth, so a teacher account cannot read operational data.
 */
const opsLogin = route(async (req, server) => {
  const key = `ops:${clientKey(req, server?.requestIP(req)?.address ?? null)}`;
  if (isThrottled(key)) {
    const retryAfter = retryAfterSeconds(key);
    logWarn("ops_login_throttled", { key, retryAfter });
    return new Response(
      JSON.stringify({ error: "too many attempts — try again later" }),
      {
        status: 429,
        headers: {
          "content-type": "application/json",
          "retry-after": String(retryAfter),
        },
      },
    );
  }

  const { password } = await parseBody(req, OpsCredentials);
  if (
    !env.OPS_PASSWORD_HASH ||
    !(await Bun.password.verify(password, env.OPS_PASSWORD_HASH))
  ) {
    recordFailure(key);
    throw new HttpError(401, "invalid operations password");
  }

  recordSuccess(key);
  const response = json({ ok: true });
  response.headers.set("set-cookie", createOpsSessionCookie());
  return response;
});

const opsLogout = route(async (req) => {
  requireOps(req);
  const response = json({ ok: true });
  response.headers.set("set-cookie", clearOpsSessionCookie());
  return response;
});

const opsMonitorSnapshot = route(async (req) => {
  requireOps(req);
  const games = all<{
    pin: string;
    snapshot: string;
    updated_at: number;
    players: number;
  }>(
    `select live_games.pin, live_games.snapshot, live_games.updated_at,
            count(live_players.player_id) as players
       from live_games
       left join live_players on live_players.pin = live_games.pin
      group by live_games.pin, live_games.snapshot, live_games.updated_at
      order by live_games.updated_at desc`,
  ).map((game) => {
    const snapshot = fromJson<{ state?: string }>(game.snapshot, {});
    return {
      pin: game.pin,
      state: snapshot.state ?? "UNKNOWN",
      players: game.players,
      idleSeconds: Math.max(
        0,
        Math.round((Date.now() - game.updated_at) / 1000),
      ),
    };
  });

  return json({
    ...opsMonitor.snapshot(),
    games: { active: games },
  });
});

/**
 * The handful of server settings the browser needs to render itself correctly.
 *
 * It has to be fetched rather than baked in: one committed bundle is served by
 * every deployment, so a build-time constant cannot say whether *this* server
 * takes new teachers. Unauthenticated on purpose — it is read before anyone has
 * signed in — so it must never grow a field that is not already public.
 */
const config = route(async () =>
  json({ registrationEnabled: env.ALLOW_REGISTRATION }),
);

// --- routes map --------------------------------------------------------------

export function makeRoutes() {
  return {
    "/api/health": { GET: health },
    "/api/ops/login": { POST: opsLogin },
    "/api/ops/logout": { POST: opsLogout },
    "/api/ops/monitor": { GET: opsMonitorSnapshot },
    "/api/config": { GET: config },
    "/api/auth/register": { POST: register },
    "/api/auth/login": { POST: login },
    "/api/quizzes": { GET: listQuizzes, POST: createQuiz },
    "/api/quizzes/:id": { GET: getQuiz, PUT: updateQuiz, DELETE: deleteQuiz },
    "/api/games": { POST: createGame },
    "/api/games/active": { GET: activeGame },
    "/api/games/:pin": { DELETE: closeGame },
    "/api/games/:pin/results": { GET: getResults },
    "/api/games/:pin/share": { POST: createShareLink, DELETE: revokeShareLink },
    "/api/public/results/:token": { GET: getPublicResults },
    "/api/stats": { GET: getStats },
    "/api/sessions": { GET: listSessions },
    "/api/sessions/:id/report": { GET: getSessionReport },
    ...uploadRoutes,
  };
}
