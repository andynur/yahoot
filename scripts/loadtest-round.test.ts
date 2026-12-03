import { expect, test } from "vitest";
import { checkPlayerRound, newPlayerRound } from "./loadtest-round";

const revealed = { ...newPlayerRound(), shown: 1, closes: 1 };
const answered = {
  ...revealed,
  sentAt: 100,
  ackAt: 102,
  accepted: 1,
  results: 1,
};

test("each selected player gets one acknowledgement and one result", () => {
  expect(checkPlayerRound(answered, true)).toEqual({
    shown: true,
    acknowledgement: true,
    scoring: true,
    close: true,
  });
  expect(
    checkPlayerRound({ ...answered, accepted: 0, rejected: 1 }, true)
      .acknowledgement,
  ).toBe(false);
  expect(
    checkPlayerRound({ ...answered, accepted: 2 }, true).acknowledgement,
  ).toBe(false);
  expect(checkPlayerRound({ ...answered, results: 0 }, true).scoring).toBe(
    false,
  );
  expect(checkPlayerRound({ ...answered, results: 2 }, true).scoring).toBe(
    false,
  );
});

test("unselected players receive the reveal but no private answer result", () => {
  expect(checkPlayerRound(revealed, false)).toEqual({
    shown: true,
    acknowledgement: true,
    scoring: true,
    close: true,
  });
  expect(checkPlayerRound({ ...revealed, results: 1 }, false).scoring).toBe(
    false,
  );
  expect(checkPlayerRound({ ...revealed, closes: 2 }, false).close).toBe(false);
  expect(checkPlayerRound({ ...revealed, shown: 0 }, false).shown).toBe(false);
});
