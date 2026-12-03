# Yahoot Rust Backend Migration

**Status** — Rust implementation and staging checks are complete. Production cutover awaits approval.

The [task list](TASKS.md) defines the work order and the evidence for each step.

## Goal

Replace the Bun backend with one Rust service. Teachers must be able to run a
quiz from a projector while students join, answer, reconnect, and see results
from phones. Keep the current React client, URLs, SQLite database, and uploads.
Keep hosting practical for a school that operates one server.

## Scope

- Port teacher and operations authentication, quiz CRUD, media uploads, live
  games, reports, public result links, health, and monitoring.
- Serve the committed React bundle from the same origin as `/api` and `/ws`.
- Preserve the HTTP and WebSocket contracts, existing data, and local hosting
  options. Correct host ownership and scoring recovery as part of the port.
- Keep the current UI and web build pipeline. A frontend rewrite, new quiz
  features, and multi-replica hosting are outside this release.

## Architecture

| Area | Decision |
| --- | --- |
| Service | Use Rust edition 2024, Axum, Tokio, and `tower-http`. Serve HTTP, WebSocket, and static files in one process. |
| Storage | Use `rusqlite` with bundled SQLite. Use one dedicated database worker with a bounded queue. Keep WAL, foreign keys, the busy timeout, and the existing migration ledger. |
| Game logic | Port the pure state machine and scoring into a domain module. Keep SQLite as the source of live state. Use reconstructible timers and serialize game mutations. |
| Wire format | Use Serde and `serde_json` for typed messages. Use the existing Zod schemas and client fixtures as compatibility checks. |
| Auth and media | Use `jsonwebtoken`, `argon2`, and a bcrypt verifier where legacy hashes require it. Use `image` and `webp` for image processing. Limit concurrent CPU-heavy work. |
| Operations | Use structured `tracing` logs. Keep the existing health and operations contracts. Package a Linux binary for systemd and the server image. Keep Caddy as the TLS proxy. |

## Product requirements

| ID | Requirement | Acceptance evidence |
| --- | --- | --- |
| R1 | Preserve teacher workflows. | The current client signs in, saves quizzes, resumes an active game, inspects reports, and creates or revokes a public link. Existing cookies, tokens, and password hashes pass compatibility fixtures. Public results omit rejoin credentials. |
| R2 | Preserve server-owned game rules. | The server controls the five-second lead-in, answer window, scoring, and state transitions. Tests cover both time boundaries, duplicate answers, rounding, tie breaks, and early close. |
| R3 | Keep game data private. | The host connection must belong to the teacher who owns the active session. Public events, host-only counts, and private player results reach their intended recipients. Player snapshots omit the correct answer until reveal. |
| R4 | Recover after process failure. | Commit question claim, scores, answer logs, and reveal state in one transaction. Publish after commit. Restart tests cover both sides of the commit. End-game retries preserve one durable result per player. |
| R5 | Keep the existing browser and media behavior. | Verify the teacher, projector, and phone flows. Verify SPA routes, asset caching, Brotli/gzip, upload limits, GIF animation, WebP output, and YouTube-only video. |
| R6 | Keep classroom performance. | At 150 clients, the full-burst run accepts every valid answer with no missing acknowledgements, dropped connections, or duplicate scoring. A second run with fewer answers verifies timer-driven close. Compare p95 acknowledgement and fan-out latency, timer drift, CPU, and memory on the same host. Investigate regressions before release approval. |
| R7 | Preserve operational recovery. | A restore rehearsal opens a copy of existing data, serves uploads, and preserves reports and public links. A rollback rehearsal starts Bun on data written by Rust and verifies login, a new game, and old results. |

## Compatibility details

- Use [protocol.ts](../../packages/shared/protocol.ts) as the wire reference.
  Keep message tags, required fields, null values, the time unit, and error
  responses. Preserve WebSocket size, idle, and backpressure behavior.
- Keep [existing migrations](../../apps/server-rust/migrations) and
  `_migrations` intact. Preserve identifiers, JSON fields, and defaults for
  older rows. Rehearse against copies of fresh and previously migrated data.
- Capture answer time at server ingress. Keep `startsAt` and `deadline` in
  epoch milliseconds. Use the stored deadline to rebuild timers after restart.
- Use a fresh snapshot to restore the client after reconnect. Treat a slow
  connection with bounded queues and the existing reconnect flow.

## Release and rollback

1. Run Bun and Rust against separate database copies. Replay the same contract
   fixtures and classroom workload on both.
2. Rehearse the release on staging. Verify that Bun can open data written by
   Rust. Keep schema changes compatible during the rollback window.
3. After release approval, drain active rooms and stop the Bun process. Take
   a consistent SQLite backup and copy the uploads. Start Rust with the same
   data paths. Keep one writer for the production database.
4. Check health, login, WebSocket play, results, and uploads. Monitor failures
   and latency. Stop Rust and restart Bun if a release check fails and Bun can
   read the latest database.
5. If Bun cannot read the latest database, preserve that database and its
   uploads. Reconcile writes made since cutover before restoring a backup.
   Record the recovery decision before returning to service.

## Baseline evidence

The old load test could pass with 600 rejected answers. MIG-01 fixed this
check and recorded the Bun baseline below.

The runs used Bun 1.4.4 on macOS arm64 over loopback. Each run used a fresh
SQLite database and the four demo questions. Only the disposable fixtures
used five-second answer windows. The load generator used 150 clients and
`JITTER_MS=2000` in both runs.

| Answer rate | Accepted | Ack p95 | Fan-out p95 | Close vs. deadline, p50 / max | Sampled server RSS | Max sampled CPU |
| --- | --- | --- | --- | --- | --- | --- |
| `1` | 600 / 600 | 5 ms | 4 ms | −2,995 / −2,947 ms | 109 MB | 12.2% |
| `0.8` | 480 / 480 | 5 ms | 5 ms | +25 / +42 ms | 109 MB | 7.9% |

Both runs had zero rejected answers, missing acknowledgements, or early
disconnects. Each selected player received one result per question. Both runs
verified the vote tally for each choice. A negative close offset shows early
close after all players answered. The timer run closed after the deadline.

For the release comparison, use the same host, fixture, and test parameters
for Bun and Rust. Measure production latency on staging.
