import { execFileSync } from "node:child_process";
/**
 * Burst load test — the thundering herd of a real classroom.
 *
 *   pnpm loadtest                      # 120 clients, localhost
 *   CLIENTS=150 pnpm loadtest
 *   JITTER_MS=500 CLIENTS=200 pnpm loadtest
 *   TARGET=wss://quiz.example.com pnpm loadtest   # against a deploy
 *
 * Three tabs tell you nothing about 100 phones answering in the same two
 * seconds. This opens N real WebSockets, has every one of them answer inside a
 * tight jitter window, and reports fan-out latency, ingest spread, per-answer
 * round-trip percentiles, dropped messages and server RSS.
 *
 * Keep this script after deploy — run it again against the live wss:// endpoint,
 * because TLS + internet latency behave nothing like loopback.
 */

import type { ServerToClient } from "@shared/protocol";
import {
  checkPlayerRound,
  newPlayerRound,
  type PlayerRound,
} from "./loadtest-round";

const CLIENTS = Number(process.env.CLIENTS ?? 120);
const JITTER_MS = Number(process.env.JITTER_MS ?? 2000);
/**
 * Fraction of clients that answer. Keep it below 1 to stop the "everyone
 * answered" early-close from firing, so the server-side deadline timer is what
 * closes the question — that is the only way to measure timer accuracy.
 */
const ANSWER_RATE = Number(process.env.ANSWER_RATE ?? 1);
const EMAIL = process.env.TEACHER_EMAIL ?? "demo@example.com";
const PASSWORD = process.env.TEACHER_PASSWORD ?? "demo1234";
const QUIZ_ID = process.env.QUIZ_ID;

/** TARGET may be http(s):// or ws(s):// — both forms are accepted. */
const RAW_TARGET =
  process.env.TARGET ?? `http://localhost:${process.env.SERVER_PORT ?? 3020}`;
const API = RAW_TARGET.replace(/^ws/, "http").replace(/\/$/, "");
const WS = API.replace(/^http/, "ws");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(
  check: () => boolean,
  timeoutMs: number,
): Promise<boolean> {
  const end = performance.now() + timeoutMs;
  while (!check()) {
    if (performance.now() >= end) return false;
    await sleep(5);
  }
  return true;
}

// ---------------------------------------------------------------------------
// stats helpers
// ---------------------------------------------------------------------------

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(
    sorted.length - 1,
    Math.ceil((p / 100) * sorted.length) - 1,
  );
  return sorted[i]!;
}

function summarize(label: string, values: number[]) {
  const s = [...values].sort((a, b) => a - b);
  return {
    label,
    n: s.length,
    p50: percentile(s, 50),
    p95: percentile(s, 95),
    max: s.at(-1) ?? 0,
  };
}

function table(rows: Array<Record<string, unknown>>) {
  for (const r of rows) {
    console.log(
      "  " +
        Object.entries(r)
          .map(([k, v]) => `${k}=${v}`)
          .join("  "),
    );
  }
}

// ---------------------------------------------------------------------------
// server resource sampling (local runs only — reads the OS, not the app)
// ---------------------------------------------------------------------------

/**
 * The server's own PID, or null if we cannot be sure we found it.
 *
 * The identity check matters: against a container the listener on the published
 * port is `docker-proxy`, and sampling *that* reports a gigabyte of RSS that has
 * nothing to do with the app. A wrong number is worse than no number, so an
 * unrecognised process reports "n/a" instead.
 */
function systemOutput(executable: string, args: string[]) {
  try {
    return execFileSync(executable, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

async function serverPid(): Promise<number | null> {
  if (!API.includes("localhost") && !API.includes("127.0.0.1")) return null;
  const port = new URL(API).port || "80";
  const pid = Number(
    systemOutput("lsof", ["-ti", `tcp:${port}`, "-sTCP:LISTEN"]).split("\n")[0],
  );
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const command = systemOutput("ps", ["-o", "command=", "-p", String(pid)]);
  return /(?:^|\/)yahoot-server(?:\s|$)/.test(command) ? pid : null;
}

async function sampleRss(pid: number): Promise<{ rssMb: number; cpu: number }> {
  const [rss, cpu] = systemOutput("ps", ["-o", "rss=,%cpu=", "-p", String(pid)])
    .split(/\s+/)
    .map(Number);
  return { rssMb: Math.round((rss ?? 0) / 1024), cpu: cpu ?? 0 };
}

// ---------------------------------------------------------------------------
// a simulated player
// ---------------------------------------------------------------------------

interface Client {
  i: number;
  ws: WebSocket;
  playerId: string | null;
  rounds: Map<string, PlayerRound>;
  rtts: number[];
  ended: number;
  errors: number;
  closedEarly: boolean;
}

function playerRound(client: Client, questionId: string): PlayerRound {
  let round = client.rounds.get(questionId);
  if (!round) {
    round = newPlayerRound();
    client.rounds.set(questionId, round);
  }
  return round;
}

function openSocket(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const t = setTimeout(() => reject(new Error("ws open timeout")), 15000);
    ws.onopen = () => {
      clearTimeout(t);
      resolve(ws);
    };
    ws.onerror = (e) => {
      clearTimeout(t);
      reject(e);
    };
  });
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

if (
  !Number.isSafeInteger(CLIENTS) ||
  CLIENTS < 1 ||
  !Number.isFinite(ANSWER_RATE) ||
  ANSWER_RATE < 0 ||
  ANSWER_RATE > 1 ||
  !Number.isFinite(JITTER_MS) ||
  JITTER_MS < 0
) {
  throw new Error(
    "Set CLIENTS to a positive integer, ANSWER_RATE to 0–1, and JITTER_MS to a nonnegative number.",
  );
}

console.log(
  `\nload test → ${API}  clients=${CLIENTS}  jitter=${JITTER_MS}ms\n`,
);

// 1. teacher session + a fresh game
const loginRes = await fetch(`${API}/api/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
});
if (!loginRes.ok) {
  console.error(`login failed (${loginRes.status}) — run: pnpm db:seed`);
  process.exit(1);
}
const { token } = await loginRes.json();
const auth = {
  "content-type": "application/json",
  authorization: `Bearer ${token}`,
};

let quizId = QUIZ_ID;
let quizDescription = QUIZ_ID;
let totalQuestions: number | undefined;
if (!quizId) {
  const { quizzes } = await (
    await fetch(`${API}/api/quizzes`, { headers: auth })
  ).json();
  const quiz =
    quizzes.find((q: any) => q.title.startsWith("Demo Quiz")) ?? quizzes[0];
  if (!quiz) {
    console.error("no quiz to play — run: pnpm db:seed");
    process.exit(1);
  }
  quizId = quiz.id;
  totalQuestions = quiz.question_count;
  if (!Number.isSafeInteger(totalQuestions) || (totalQuestions ?? 0) < 1) {
    throw new Error("The quiz needs at least one question.");
  }
  quizDescription = `"${quiz.title}" (${quiz.question_count} questions)`;
}

const gameResponse = await fetch(`${API}/api/games`, {
  method: "POST",
  headers: auth,
  body: JSON.stringify({ quizId }),
});
if (!gameResponse.ok)
  throw new Error(`game creation failed (${gameResponse.status})`);
const { pin } = (await gameResponse.json()) as { pin: string };
console.log(`quiz ${quizDescription}, pin ${pin}`);

const pid = await serverPid();
const baselineRss = pid ? (await sampleRss(pid)).rssMb : 0;

// 2. host socket drives the game
const hostMsgs: { message: ServerToClient; at: number }[] = [];
let hostClosed = false;
const host = await openSocket(`${WS}/ws?pin=${pin}&role=host&token=${token}`);
host.onclose = () => {
  hostClosed = true;
};
host.onmessage = (e) =>
  hostMsgs.push({
    message: JSON.parse(String(e.data)) as ServerToClient,
    at: Date.now(),
  });

// 3. connect the herd
const clients: Client[] = [];
const connectStart = Date.now();
let connectFailures = 0;

await Promise.all(
  Array.from({ length: CLIENTS }, async (_, i) => {
    try {
      const ws = await openSocket(`${WS}/ws?pin=${pin}&role=player`);
      const c: Client = {
        i,
        ws,
        playerId: null,
        rounds: new Map(),
        rtts: [],
        ended: 0,
        errors: 0,
        closedEarly: false,
      };
      ws.onclose = () => {
        c.closedEarly = true;
      };
      ws.onmessage = (e) => {
        const m = JSON.parse(String(e.data)) as ServerToClient;
        switch (m.type) {
          case "STATE_SNAPSHOT":
            if (m.you) c.playerId = m.you.playerId;
            break;
          case "QUESTION_SHOWN": {
            const round = playerRound(c, m.question.id);
            if (round.shown++ === 0) round.shownAt = Date.now();
            break;
          }
          case "ANSWER_ACCEPTED":
          case "ANSWER_REJECTED": {
            const round = playerRound(c, m.questionId);
            if (m.type === "ANSWER_ACCEPTED") round.accepted++;
            else round.rejected++;
            if (round.ackAt === 0) {
              round.ackAt = Date.now();
              if (round.sentAt) c.rtts.push(round.ackAt - round.sentAt);
            }
            break;
          }
          case "ANSWER_RESULT":
            playerRound(c, m.questionId).results++;
            break;
          case "QUESTION_CLOSED":
            playerRound(c, m.questionId).closes++;
            break;
          case "GAME_ENDED":
            c.ended++;
            break;
          case "ERROR":
            c.errors++;
            break;
        }
      };
      clients.push(c);
    } catch {
      connectFailures++;
    }
  }),
);

clients.sort((a, b) => a.i - b.i);
const connectMs = Date.now() - connectStart;
console.log(
  `connected ${clients.length}/${CLIENTS} sockets in ${connectMs}ms` +
    (connectFailures ? `  (${connectFailures} failed)` : ""),
);

// 4. everyone joins
const joinStart = Date.now();
for (const c of clients) {
  c.ws.send(
    JSON.stringify({ type: "PLAYER_JOIN", pin, nickname: `bot${c.i}` }),
  );
}
// wait for identities to settle
for (let i = 0; i < 100 && clients.some((c) => !c.playerId); i++)
  await sleep(50);
const joined = clients.filter((c) => c.playerId).length;
console.log(
  `joined ${joined}/${clients.length} players in ${Date.now() - joinStart}ms\n`,
);

if (joined !== CLIENTS) {
  throw new Error(`Expected ${CLIENTS} joined players, got ${joined}.`);
}

// 5. Play every question. Keep observations until the game ends so a late
// duplicate cannot be counted against the next question or escape the verdict.
const answerCount =
  ANSWER_RATE === 1
    ? clients.length
    : Math.min(clients.length - 1, Math.ceil(clients.length * ANSWER_RATE));
const answering = clients.slice(0, answerCount);
const selected = new Set(answering);
const questionIds = new Set<string>();
const fanout: number[] = [];
const ingest: number[] = [];
const closeAccuracy: number[] = [];
const issues: string[] = [];
let peakRss = baselineRss;
let peakCpu = 0;

for (let qi = 0; qi < (totalQuestions ?? 1); qi++) {
  const openedAt = Date.now();
  host.send(JSON.stringify({ type: "HOST_START_QUESTION", pin }));

  const shownEvents = () =>
    hostMsgs.flatMap(({ message }) =>
      message.type === "QUESTION_SHOWN" && message.question.index === qi
        ? [message.question]
        : [],
    );
  if (!(await waitUntil(() => shownEvents().length > 0, 2000))) {
    throw new Error(`Host did not receive question ${qi + 1}.`);
  }
  const question = shownEvents()[0]!;
  if (
    !Number.isSafeInteger(question.total) ||
    question.total < 1 ||
    (totalQuestions !== undefined && question.total !== totalQuestions)
  ) {
    throw new Error(`Invalid question total for question ${qi + 1}.`);
  }
  totalQuestions = question.total;
  if (
    questionIds.has(question.id) ||
    !Number.isFinite(question.startsAt) ||
    !Number.isFinite(question.deadline) ||
    question.startsAt >= question.deadline
  ) {
    throw new Error(
      `Invalid question ID or answer window for question ${qi + 1}.`,
    );
  }
  questionIds.add(question.id);
  const rounds = clients.map((client) => playerRound(client, question.id));
  if (
    !(await waitUntil(() => rounds.every((round) => round.shown > 0), 2000))
  ) {
    throw new Error(`Some players did not receive question ${qi + 1}.`);
  }
  fanout.push(Math.max(...rounds.map((round) => round.shownAt)) - openedAt);

  const answerRounds = answering.map((client) =>
    playerRound(client, question.id),
  );
  const expectedTally: number[] = question.choices.map(() => 0);
  await sleep(Math.max(0, question.startsAt - Date.now()));
  const firstSend = Date.now();
  if (answerCount > 0 && firstSend + JITTER_MS >= question.deadline) {
    throw new Error(
      `The answer window for question ${qi + 1} is too short for JITTER_MS=${JITTER_MS}.`,
    );
  }
  await Promise.all(
    answering.map(async (client, index) => {
      const choiceIndex = client.i % expectedTally.length;
      expectedTally[choiceIndex] = (expectedTally[choiceIndex] ?? 0) + 1;
      await sleep(Math.random() * JITTER_MS);
      answerRounds[index]!.sentAt = Date.now();
      client.ws.send(
        JSON.stringify({
          type: "PLAYER_ANSWER",
          questionId: question.id,
          choiceIndex,
        }),
      );
    }),
  );
  const sendWindow = Date.now() - firstSend;

  await waitUntil(() => answerRounds.every((round) => round.ackAt > 0), 3000);
  const acks = answerRounds.map((round) => round.ackAt).filter(Boolean);
  if (acks.length) ingest.push(Math.max(...acks) - Math.min(...acks));

  if (pid) {
    const s = await sampleRss(pid);
    peakRss = Math.max(peakRss, s.rssMb);
    peakCpu = Math.max(peakCpu, s.cpu);
  }

  const hostClose = () =>
    hostMsgs.find(
      ({ message }) =>
        message.type === "QUESTION_CLOSED" &&
        message.questionId === question.id,
    );
  const closeBudgetMs = Math.max(0, question.deadline - Date.now()) + 5000;
  if (!(await waitUntil(() => hostClose() !== undefined, closeBudgetMs))) {
    throw new Error(`Host did not receive the reveal for question ${qi + 1}.`);
  }
  const closed = hostClose()!;
  const closedAt = closed.at;
  const closeDelta = closedAt - question.deadline;
  closeAccuracy.push(closeDelta);
  if (ANSWER_RATE < 1 && closeDelta < 0) {
    issues.push(
      `Question ${qi + 1} closed before its deadline in the timer run.`,
    );
  }
  const tally =
    closed.message.type === "QUESTION_CLOSED" ? closed.message.tally : [];
  if (
    tally.length !== expectedTally.length ||
    tally.some((votes, index) => votes !== expectedTally[index])
  ) {
    issues.push(
      `Question ${qi + 1} tally does not match the submitted choices.`,
    );
  }
  await waitUntil(
    () =>
      rounds.every((round) => round.closes > 0) &&
      answerRounds.every((round) => round.results > 0),
    3000,
  );
  const counted = tally.reduce((sum, votes) => sum + votes, 0);
  console.log(
    `Q${qi + 1}: fanout=${fanout[qi]}ms  ackSpread=${acks.length ? ingest.at(-1) : "n/a"}ms  sendWindow=${sendWindow}ms  tallied=${counted}/${answerCount}`,
  );

  host.send(JSON.stringify({ type: "HOST_NEXT", pin }));
  if (
    !(await waitUntil(
      () =>
        hostMsgs.filter(({ message }) => message.type === "LEADERBOARD")
          .length > qi,
      3000,
    ))
  ) {
    throw new Error(
      `Host did not receive the leaderboard for question ${qi + 1}.`,
    );
  }
}

// 6. Finish and verify the complete conversation before reporting success.
host.send(JSON.stringify({ type: "HOST_NEXT", pin }));
await waitUntil(
  () =>
    hostMsgs.some(({ message }) => message.type === "GAME_ENDED") &&
    clients.every((client) => client.ended > 0),
  3000,
);

let accepted = 0;
let rejected = 0;
let dropped = 0;
let failedAcknowledgements = 0;
let failedScores = 0;
let failedBroadcasts = 0;
for (const client of clients) {
  for (const id of questionIds) {
    const round = playerRound(client, id);
    const shouldAnswer = selected.has(client);
    const check = checkPlayerRound(round, shouldAnswer);
    accepted += round.accepted;
    rejected += round.rejected;
    if (shouldAnswer && round.ackAt === 0) dropped++;
    if (!check.acknowledgement) failedAcknowledgements++;
    if (!check.scoring) failedScores++;
    if (!check.shown || !check.close) failedBroadcasts++;
  }
  if (client.rounds.size !== questionIds.size || client.ended !== 1)
    failedBroadcasts++;
}
for (const id of questionIds) {
  const shown = hostMsgs.filter(
    ({ message }) =>
      message.type === "QUESTION_SHOWN" && message.question.id === id,
  );
  const closed = hostMsgs.filter(
    ({ message }) =>
      message.type === "QUESTION_CLOSED" && message.questionId === id,
  );
  if (shown.length !== 1 || closed.length !== 1) failedBroadcasts++;
}
if (totalQuestions === undefined)
  throw new Error("The host received no questions.");

if (
  hostMsgs.filter(({ message }) => message.type === "LEADERBOARD").length !==
    totalQuestions ||
  hostMsgs.filter(({ message }) => message.type === "GAME_ENDED").length !== 1
) {
  failedBroadcasts++;
}

const errors =
  clients.reduce((n, c) => n + c.errors, 0) +
  hostMsgs.filter(({ message }) => message.type === "ERROR").length;
const droppedSockets =
  clients.filter((c) => c.closedEarly).length + Number(hostClosed);

console.log(`\n${"=".repeat(58)}`);
console.log(
  `clients=${clients.length}  questions=${totalQuestions}  jitter=${JITTER_MS}ms  answerRate=${ANSWER_RATE}`,
);
console.log("=".repeat(58));

table([
  summarize(
    "answer round-trip (ms)",
    clients.flatMap((c) => c.rtts),
  ),
  summarize("broadcast fan-out (ms)", fanout),
  summarize("ack spread, first→last (ms)", ingest),
  summarize("close vs deadline (ms)", closeAccuracy),
  {
    accepted,
    expected: answerCount * totalQuestions,
    rejected,
    errors,
    dropped,
    socketsClosedEarly: droppedSockets,
  },
  pid
    ? { serverRssMb: `${baselineRss}→${peakRss}`, peakCpuPct: peakCpu }
    : { serverRssMb: "n/a — measure the server process separately" },
  {
    failedAcknowledgements,
    failedScores,
    failedBroadcasts,
    scoredOncePerQuestion: failedScores === 0 ? "OK" : "BROKEN",
  },
]);

for (const issue of issues) console.error(issue);
const clean =
  issues.length === 0 &&
  errors === 0 &&
  droppedSockets === 0 &&
  failedAcknowledgements === 0 &&
  failedScores === 0 &&
  failedBroadcasts === 0;
console.log(
  `\n${clean ? "CLEAN — all expected answers and results received" : "DEGRADED — investigate the counts above"}\n`,
);
process.exit(clean ? 0 : 1);
