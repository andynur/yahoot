export interface PlayerRound {
  shown: number;
  shownAt: number;
  sentAt: number;
  ackAt: number;
  accepted: number;
  rejected: number;
  results: number;
  closes: number;
}

export function newPlayerRound(): PlayerRound {
  return {
    shown: 0,
    shownAt: 0,
    sentAt: 0,
    ackAt: 0,
    accepted: 0,
    rejected: 0,
    results: 0,
    closes: 0,
  };
}

export function checkPlayerRound(round: PlayerRound, shouldAnswer: boolean) {
  const expected = Number(shouldAnswer);
  return {
    shown: round.shown === 1,
    acknowledgement:
      round.accepted === expected &&
      round.rejected === 0 &&
      (shouldAnswer
        ? round.sentAt > 0 && round.ackAt >= round.sentAt
        : round.sentAt === 0),
    scoring: round.results === expected,
    close: round.closes === 1,
  };
}
