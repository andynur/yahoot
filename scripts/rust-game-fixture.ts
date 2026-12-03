import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import { Database } from "./sqlite";
import {
  parseServerMessage,
  type ClientToServer,
  type ServerToClient,
} from "../packages/shared/protocol";

export function connect(
  base: string,
  pin: string,
  role: string,
  token?: string,
) {
  const url = new URL("/ws", base);
  url.protocol = "ws:";
  url.search = new URLSearchParams({
    pin,
    role,
    ...(token ? { token } : {}),
  }).toString();
  const ws = new WebSocket(url);
  const frames: ServerToClient[] = [];
  const raw: unknown[] = [];
  let failure: unknown;
  let cursor = 0;
  ws.addEventListener("message", ({ data }) => {
    try {
      const frame = parseServerMessage(data);
      assert(frame, `Invalid ${role} frame: ${data}`);
      frames.push(frame);
      raw.push(JSON.parse(data));
    } catch (error) {
      failure = error;
    }
  });
  return {
    ws,
    raw,
    send(frame: ClientToServer) {
      ws.send(JSON.stringify(frame));
    },
    async next<Type extends ServerToClient["type"]>(type: Type) {
      const stop = Date.now() + 8000;
      while (
        Date.now() < stop &&
        !failure &&
        !frames[cursor] &&
        ws.readyState < WebSocket.CLOSING
      ) {
        await sleep(5);
      }
      if (failure) throw failure;
      const frame = frames[cursor++];
      assert(frame, `${role} did not receive ${type}`);
      assert.equal(frame.type, type, `${role} frame ${cursor}`);
      return frame as Extract<ServerToClient, { type: Type }>;
    },
    sequence() {
      assert.equal(cursor, frames.length, `Unexpected trailing ${role} frames`);
      return frames.map((frame) => frame.type);
    },
  };
}

export async function playFixtureGame(
  base: string,
  databasePath: string,
  pin: string,
  teacher: string,
  privateIds = false,
) {
  const sockets: WebSocket[] = [];
  const tokens = new Map<string, string>([[pin, "<pin>"]]);
  function open(role: string, token?: string) {
    const client = connect(base, pin, role, token);
    sockets.push(client.ws);
    return client;
  }

  try {
    const host = open("host", teacher);
    await host.next("STATE_SNAPSHOT");
    const players: ReturnType<typeof connect>[] = [];
    let alexId: string | undefined;
    // Join in non-alphabetical order to exercise the ranking tie-break.
    for (const nickname of ["Alex", "Cameron", "Blair"]) {
      const player = open("player");
      await player.next("STATE_SNAPSHOT");
      player.send({ type: "PLAYER_JOIN", pin, nickname, avatar: "🦊" });
      const joined = await host.next("PLAYER_JOINED");
      for (const peer of [...players, player])
        assert.deepEqual(await peer.next("PLAYER_JOINED"), joined);
      const snapshot = await player.next("STATE_SNAPSHOT");
      assert(snapshot.you);
      if (nickname === "Alex") alexId = snapshot.you.playerId;
      const credential = snapshot.you.playerId;
      assert.equal(joined.playerId === credential, !privateIds);
      const label = `<player_${nickname.toLowerCase()}>`;
      tokens.set(credential, label);
      tokens.set(joined.playerId, label);
      players.push(player);
    }
    const [alex, cameron, blair] = players;
    assert(alex && cameron && blair && alexId);

    const rejoin = open("player");
    await rejoin.next("STATE_SNAPSHOT");
    rejoin.send({ type: "PLAYER_REJOIN", pin, playerId: alexId });
    const recovered = await rejoin.next("STATE_SNAPSHOT");
    assert.equal(recovered.you?.playerId, alexId);
    const rejoinSequence = rejoin.sequence();
    rejoin.ws.close();

    host.send({ type: "HOST_START_QUESTION", pin });
    const { question } = await host.next("QUESTION_SHOWN");
    for (const player of players) await player.next("QUESTION_SHOWN");
    assert.equal(question.deadline - question.startsAt, 5000);

    const answer = {
      type: "PLAYER_ANSWER",
      questionId: question.id,
      choiceIndex: 0,
    } as const;
    alex.send(answer);
    assert.equal((await alex.next("ANSWER_REJECTED")).reason, "not_open_yet");
    await sleep(Math.max(0, question.startsAt - Date.now() + 10));
    alex.send(answer);
    await alex.next("ANSWER_ACCEPTED");
    await host.next("ANSWER_COUNT");
    alex.send(answer);
    assert.equal(
      (await alex.next("ANSWER_REJECTED")).reason,
      "already_answered",
    );
    for (const player of [cameron, blair]) {
      player.send({ ...answer, choiceIndex: 1 });
      await player.next("ANSWER_ACCEPTED");
      await host.next("ANSWER_COUNT");
    }

    const outcome = await alex.next("ANSWER_RESULT");
    for (const player of [blair, cameron]) {
      assert.equal((await player.next("ANSWER_RESULT")).pointsAwarded, 0);
    }
    for (const client of [host, ...players]) {
      const reveal = await client.next("QUESTION_CLOSED");
      assert.deepEqual(reveal.tally, [1, 2]);
    }

    const db = new Database(databasePath, { readonly: true });
    try {
      const accepted = db
        .query<{ answered_at: number }, [string, string]>(
          "select answered_at from live_answers where pin = ? and player_id = ?",
        )
        .get(pin, alexId);
      assert(accepted);
      const elapsed = accepted.answered_at - question.startsAt;
      assert(elapsed >= 0 && elapsed < 5000);
      assert.equal(outcome.pointsAwarded, Math.round(1000 - elapsed / 10));
      assert.equal(outcome.totalScore, outcome.pointsAwarded);
    } finally {
      db.close();
    }

    host.send({ type: "HOST_NEXT", pin });
    for (const client of [host, ...players]) {
      const leaderboard = await client.next("LEADERBOARD");
      assert.deepEqual(
        leaderboard.leaderboard.map((row) => row.nickname),
        ["Alex", "Blair", "Cameron"],
      );
      if (privateIds) {
        assert.equal(
          leaderboard.leaderboard[0]?.playerId === alexId,
          client === alex,
        );
      }
    }
    host.send({ type: "HOST_NEXT", pin });
    for (const client of [host, ...players]) await client.next("GAME_ENDED");

    const wire = {
      host: host.raw,
      alex: alex.raw,
      rejoin: rejoin.raw,
      sequences: {
        host: host.sequence(),
        alex: alex.sequence(),
        blair: blair.sequence(),
        cameron: cameron.sequence(),
        rejoin: rejoinSequence,
      },
    };
    function normalize(key: string, value: unknown) {
      if (typeof value === "string" && tokens.has(value))
        return tokens.get(value);
      if (value === question.startsAt && key === "startsAt")
        return "<starts_at>";
      if (value === question.deadline && key === "deadline")
        return "<deadline>";
      if (
        value === outcome.pointsAwarded &&
        ["score", "final_score", "totalScore", "pointsAwarded"].includes(key)
      ) {
        return "<live_points>";
      }
      return value;
    }
    return { wire, question, outcome, normalize };
  } finally {
    for (const ws of sockets) ws.close();
  }
}
