# Yahoot Rust Migration Tasks

Use the [PRD](PRD.md) for requirements. Commands from completed tasks describe
the historical test environment. Use [the current development guide](../../README.md)
for new checks. Record the test command, fixture,
and result for each completed task.

## Phase 0 — Baseline and contracts

- [x] **MIG-01 — Repair the classroom load test.** Wait for `startsAt` and
  collect acknowledgements from before each burst. Check answers and results
  per player and question. Fail when valid answers are rejected or scoring
  is missing. Record full-burst and timer-close results on Bun at 150 clients.
  Verified with `CLIENTS=150 bun run loadtest` at answer rates `1` and
  `0.8`. See the [baseline results](PRD.md#baseline-evidence). Covers R2, R4, R6.
- [x] **MIG-02 — Capture Bun compatibility fixtures.** Record REST status codes
  and response shapes, WebSocket sequences, scoring, ranking, authentication,
  and static headers. Build a sanitized legacy SQLite fixture with accounts,
  quizzes, uploads, completed sessions, and share links. Verify the fixtures
  on Bun. Verified with `bun scripts/rust-bun-compat.ts`. See the
  [fixture instructions](fixtures/README.md). Covers R1–R5, R7.

## Phase 1 — Play one complete game

- [x] **MIG-03 — Add the Rust service skeleton.** Depends on MIG-02. Add the
  Cargo project, pin the toolchain and lock dependencies, and add health and
  configuration. Connect the dedicated SQLite worker. Verify fresh setup,
  repeated migration, and startup with the legacy fixture. Covers R5, R7.
  Verified with `cargo test --locked` and the
  [Rust startup smoke test](fixtures/README.md#verify-rust-startup).
- [x] **MIG-04 — Port teacher auth and game creation.** Depends on MIG-03.
  Verify existing JWTs and password hashes. Port game creation, active-game
  lookup, and explicit close. Verify that each teacher can access their own
  sessions. Verify host ownership before joining the host topic. Covers R1, R3.
  Verified with the [Rust teacher and lobby smoke test](fixtures/README.md#verify-teacher-login-and-lobbies).
  Host topic subscriptions start in MIG-05.
- [x] **MIG-05 — Port the game state machine and WebSocket.** Depends on
  MIG-03 and MIG-04. Port lobby, join/rejoin, snapshots, timing, answers,
  scoring, reveal, leaderboard, and game end. Preserve separate topics,
  bounded buffers, and disconnect cleanup. Run domain and wire fixture tests.
  Play a complete game with the current React client. Covers R2–R4.
  Verified with `cargo test --locked` and the
  [Rust live-game checks](fixtures/README.md#verify-rust-live-games).
  The React host and iPhone-sized player completed a game on a disposable
  fixture. Both 150-client load runs passed.
- [x] **MIG-06 — Verify transactions and restart recovery.** Depends on MIG-05.
  Test concurrent answers and timer/host commands. Interrupt the service
  before and after the score transaction commits. Verify snapshot recovery,
  no partial scores, and one durable result per player after a finish retry.
  Test the handling of a legacy session interrupted during scoring.
  Covers R2, R4, R7. The [scoring recovery checks](fixtures/README.md#verify-scoring-recovery)
  passed on disposable SQLite fixtures. Both 150-client load runs passed.

## Phase 2 — Complete backend parity

- [x] **MIG-07 — Port teacher and public APIs.** Depends on MIG-04 and MIG-05.
  Port registration, quiz CRUD, stats, reporting, and public results.
  Verify legacy reports, restored public links, revocation, authorization,
  and response contracts. Covers R1, R3. The
  [teacher and public API checks](fixtures/README.md#verify-teacher-and-public-apis)
  passed on a disposable copy of the legacy fixture.
- [x] **MIG-08 — Port uploads and static serving.** Depends on MIG-03.
  Verify existing upload URLs, file and pixel limits, GIF passthrough,
  lossy WebP output, and bounded decoding. Verify compressed bundle assets,
  cache headers, missing asset responses, and SPA deep links. Covers R5.
  The [media and static checks](fixtures/README.md#verify-uploads-and-static-serving)
  passed on a disposable fixture.
- [x] **MIG-09 — Port operations and package the service.** Depends on MIG-05
  and MIG-08. Preserve ops login, cookies, and monitoring responses. Add
  structured logging, Linux packaging, and a staging service configuration.
  Verify a local release start, shutdown, health check, and restart.
  Covers R5, R7. The [operations smoke test](fixtures/README.md#verify-rust-operations)
  passed on macOS arm64 with disposable SQLite fixtures. The Linux arm64
  package and runtime image passed health and shutdown checks. The runtime
  image preserved login and the operations cookie after restart.

## Phase 3 — Release rehearsal and cutover

- [x] **MIG-10 — Verify parity and performance.** Depends on MIG-01 and
  MIG-06 through MIG-09. Run `cargo fmt --check`,
  `cargo clippy --all-targets -- -D warnings`, `cargo test --locked`,
  `bun test`, `bun run typecheck`, and `bun run check:web`.
  Verify phone and projector flows. Compare matched 150-client workloads
  on Bun and Rust. Save results for the burst and timer-close runs.
  The local gates, committed-client flows, and all eight classroom runs passed.
  See the [MIG-10 evidence](evidence/MIG-10.md) for the latency investigation,
  bundle reproducibility gap, and open Bun dependency advisory. Covers R1–R7.
- [x] **MIG-11 — Rehearse cutover and rollback.** Depends on MIG-10. Test
  backup, restore, and restart on staging with separate copies of data and
  uploads. Verify that Bun can use writes made by Rust during the rehearsal.
  Record rollback checks and the release decision. Covers R7.
  The [local arm64 and target amd64 staging rehearsals](evidence/MIG-11.md)
  passed. Production release approval remains pending.
- [ ] **MIG-12 — Cut over the production service.** Depends on MIG-11 and
  release approval. Use the [release procedure](PRD.md#release-and-rollback).
  Verify production smoke checks and record the outcome. Keep the Bun release
  available during the rollback window. Covers R6, R7.
