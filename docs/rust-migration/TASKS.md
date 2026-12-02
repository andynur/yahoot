# Yahoot Rust Migration Tasks

All implementation tasks are open. Use the [PRD](PRD.md) for requirements.
Record the commit, test command, fixture, and result before closing a task.

## Phase 0 — Baseline and contracts

- [ ] **MIG-01 — Repair the classroom load test.** Wait for `startsAt` and
  collect acknowledgements from before each burst. Check answers and results
  per player and question. Fail when valid answers are rejected or scoring
  is missing. Record full-burst and timer-close results on Bun at 150 clients.
  Verify with `CLIENTS=150 bun run loadtest` and a run with `ANSWER_RATE<1`.
  Covers R2, R4, R6.
- [ ] **MIG-02 — Capture Bun compatibility fixtures.** Record REST status codes
  and response shapes, WebSocket sequences, scoring, ranking, authentication,
  and static headers. Build a sanitized legacy SQLite fixture with accounts,
  quizzes, uploads, completed sessions, and share links. Verify the fixtures
  on Bun. Covers R1–R5, R7.

## Phase 1 — Play one complete game

- [ ] **MIG-03 — Add the Rust service skeleton.** Depends on MIG-02. Add the
  Cargo project, pin the toolchain and lock dependencies, and add health and
  configuration. Connect the dedicated SQLite worker. Verify fresh setup,
  repeated migration, and startup with the legacy fixture. Covers R5, R7.
- [ ] **MIG-04 — Port teacher auth and game creation.** Depends on MIG-03.
  Verify existing JWTs and password hashes. Port game creation, active-game
  lookup, and explicit close. Verify that each teacher can access their own
  sessions. Verify host ownership before joining the host topic. Covers R1, R3.
- [ ] **MIG-05 — Port the game state machine and WebSocket.** Depends on
  MIG-03 and MIG-04. Port lobby, join/rejoin, snapshots, timing, answers,
  scoring, reveal, leaderboard, and game end. Preserve separate topics,
  bounded buffers, and disconnect cleanup. Run domain and wire fixture tests.
  Play a complete game with the current React client. Covers R2–R4.
- [ ] **MIG-06 — Verify transactions and restart recovery.** Depends on MIG-05.
  Test concurrent answers and timer/host commands. Interrupt the service
  before and after the score transaction commits. Verify snapshot recovery,
  no partial scores, and one durable result per player after a finish retry.
  Test the handling of a legacy session interrupted during scoring.
  Covers R2, R4, R7.

## Phase 2 — Complete backend parity

- [ ] **MIG-07 — Port teacher and public APIs.** Depends on MIG-04 and MIG-05.
  Port registration, quiz CRUD, stats, reporting, and public results.
  Verify legacy reports, restored public links, revocation, authorization,
  and response contracts. Covers R1, R3.
- [ ] **MIG-08 — Port uploads and static serving.** Depends on MIG-03.
  Verify existing upload URLs, file and pixel limits, GIF passthrough,
  lossy WebP output, and bounded decoding. Verify compressed bundle assets,
  cache headers, missing asset responses, and SPA deep links. Covers R5.
- [ ] **MIG-09 — Port operations and package the service.** Depends on MIG-05
  and MIG-08. Preserve ops login, cookies, and monitoring responses. Add
  structured logging, Linux packaging, and a staging service configuration.
  Verify a local release start, shutdown, health check, and restart.
  Covers R5, R7.

## Phase 3 — Release rehearsal and cutover

- [ ] **MIG-10 — Verify parity and performance.** Depends on MIG-01 and
  MIG-06 through MIG-09. Run `cargo fmt --check`,
  `cargo clippy --all-targets -- -D warnings`, `cargo test --locked`,
  `bun test`, `bun run typecheck`, and `bun run check:web`.
  Verify phone and projector flows. Compare matched 150-client workloads
  on Bun and Rust. Save results for the burst and timer-close runs.
  Covers R1–R7.
- [ ] **MIG-11 — Rehearse cutover and rollback.** Depends on MIG-10. Test
  backup, restore, and restart on staging with separate copies of data and
  uploads. Verify that Bun can use writes made by Rust during the rehearsal.
  Record rollback checks and the release decision. Covers R7.
- [ ] **MIG-12 — Cut over the production service.** Depends on MIG-11 and
  release approval. Use the [release procedure](PRD.md#release-and-rollback).
  Verify production smoke checks and record the outcome. Keep the Bun release
  available during the rollback window. Covers R6, R7.
