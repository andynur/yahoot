# Game Flow

The pure state machine is `apps/server/game/machine.ts`; orchestration is `engine.ts`; live persistence is `state/store.ts`.

```text
LOBBY -> QUESTION_ACTIVE -> ANSWERS_LOCKED -> REVEAL
REVEAL -> LEADERBOARD -> QUESTION_ACTIVE | ENDED
```

Only the server advances states. The web renders snapshots/events and may show a cosmetic countdown from the absolute `deadline`.

## Timing and Scoring

- `askedAt`, `deadline`, and `answeredAt` are server timestamps.
- Reject answers unless the state is `QUESTION_ACTIVE` and receive time is before the deadline.
- Call `computeScore` on the server only.
- Claim scoring atomically with `store.claimScoring`; exactly one caller scores a question.

## Persistence and Lifecycle

During play, players, answers, scores, snapshots, ranks, and logs live only in `live_*` tables. On game end, write durable results and close the session in one transaction, publish the final event, then purge live rows.

One teacher has one live game. Creating a game resumes the same quiz or ends a different active quiz. Refresh recovery uses `GET /api/games/active`, not browser memory. Lobby cancellation uses the existing end-game path.

In-memory auto-close timers are allowed only because `engine.rehydrate()` rebuilds them from stored deadlines after restart. Preserve the abandonment rule: no subscribed host **and** inactivity beyond the grace period. Tests should cover legal/illegal transitions, late and duplicate answers, exactly-once scoring, restart recovery, and cleanup whenever the changed behavior touches them.
