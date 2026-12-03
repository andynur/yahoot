# Compatibility fixtures

The [recorded legacy contract](bun-contract.json) contains response shapes,
WebSocket messages, ranking, and static headers captured before the backend
migration. The original runtime is available from the pre-cutover Git
revision for rollback. The current checks require Node.js, pnpm, and Rustup.

Create a disposable legacy SQLite fixture with the command below. The
destination must be a new directory.

```sh
pnpm exec tsx scripts/rust-legacy-fixture.ts /tmp/yahoot-legacy-fixture
```

The seed adds two teachers, one quiz, a completed game, and a share link.
The builder preserves the historical password hash and applies the existing
SQL migrations. Use the generated `legacy.db` with the `uploads/` directory.
The fixture teacher email is `teacher@example.test`. The fixture password is
`yahoot-fixture-password`. The completed session uses PIN `123456` and share
token `legacy-fixture-share`.

To build Rust and verify all seven fixtures, run:

```sh
cargo build --locked
pnpm test:smoke
```

## Verify Rust startup

Run these commands from the repository root with Rustup, Node.js, and pnpm installed.
Cargo uses the toolchain specified in `rust-toolchain.toml`.

```sh
cargo build --locked
cargo test --locked
pnpm exec tsx scripts/rust-skeleton-smoke.ts
```

The smoke test starts Rust with a fresh SQLite file and restarts it on the
same file. It also starts Rust on a separate copy of the legacy fixture.
The test compares `/api/health` and `/api/config` with the Bun recording.
It checks that both databases use WAL and pass the SQLite integrity checks.
The test compares the migration ledger and legacy rows before and after startup.

## Verify Rust operations

From the repository root, run the operations test against a release build.

```sh
cargo build --locked --release
pnpm exec tsx scripts/rust-ops-smoke.ts target/release/yahoot-server
```

The test starts Rust on a copy of the legacy fixture. It checks both password
formats, throttling, protected routes, and signed cookies. It verifies HTTP,
WebSocket, and live-room counters. It stops Rust with an active socket and
checks the close frame, exit code, and JSON logs. It restarts Rust on the same
copy and verifies health, the existing cookie, and the restored room.

See [Rust staging](../../../deploy/README.md#rust-staging) to build the Linux
binary and runtime image.

## Start Rust manually

Set `DATABASE_PATH` to an absolute path in a disposable directory for a manual run.

```sh
BIND_HOST=127.0.0.1 DATABASE_PATH=/tmp/yahoot-rust-test/yahoot.db \
  JWT_SECRET=yahoot-local-test-only cargo run --locked
```

The service reads environment variables and resolves relative database paths
from its working directory. Run it from the repository root to use the default
`./data/yahoot.db`. `PORT` takes precedence over `SERVER_PORT`.
When neither variable is set, the port is `3020`. The service applies pending migrations
before it accepts HTTP requests.

## Verify teacher login and lobbies

Run these commands from the repository root after you install the pnpm workspace
dependencies.

```sh
cargo build --locked
pnpm exec tsx scripts/rust-teacher-smoke.ts
```

The test uses a copy of the legacy SQLite fixture. It verifies legacy teacher tokens and Rust-issued JWT signatures. It tests Argon2 and bcrypt login, login
throttling, and rejection of expired or invalid tokens.

The test checks lobby creation and resume, lookup after restart, and explicit
close. It verifies that each teacher can access only their own lobby. It checks
that the host upgrade rejects a token from another teacher. It also verifies
that replacing a lobby saves results and that a failed replacement preserves
the active lobby.

Set `JWT_SECRET` to the same value on both services when you test existing
teacher tokens. The Rust host endpoint checks ownership before accepting a
WebSocket upgrade. It checks the owner again before subscribing the host.

## Verify Rust live games

Run these commands from the repository root.

```sh
cargo build --locked
cargo test --locked
pnpm exec tsx scripts/rust-game-smoke.ts
```

The test uses a disposable copy of the legacy fixture. It compares a full game
with the Bun wire recording. It checks payloads, event order, timing, score,
rank, and durable results. A second game checks timer-driven close,
reconnect during the question and reveal, and explicit close.

Rust sends stable public player IDs on shared events. A player's socket
receives its own rejoin ID in its snapshot and leaderboard row. The fixture
compares these IDs as references to the same player. It also checks that a
public ID cannot rejoin a player. Rust rejects choices outside the question's
answer list before recording a vote.

The Orca browser check used the committed bundle with a disposable quiz.
A local proxy sent game requests and WebSocket traffic to Rust. A separate
Bun fixture supplied the static bundle, quiz list, and dashboard data.
The teacher signed in and hosted the quiz. An iPhone 15 emulation joined,
answered correctly, and showed first place. The host showed the tally and
podium. SQLite recorded the same score of 617 for the ended session.

### Local classroom runs

Use `QUIZ_ID` to run against Rust before the quiz-list endpoint is available.
Use a disposable database with the four demo questions and five-second
answer windows. Set `FIXTURE_QUIZ_ID` to the demo quiz ID from that database.
Set the target to the Rust service on loopback.

```sh
TARGET=http://127.0.0.1:3020 QUIZ_ID="$FIXTURE_QUIZ_ID" CLIENTS=150 JITTER_MS=2000 ANSWER_RATE=1 pnpm loadtest
TARGET=http://127.0.0.1:3020 QUIZ_ID="$FIXTURE_QUIZ_ID" CLIENTS=150 JITTER_MS=2000 ANSWER_RATE=0.8 pnpm loadtest
```

| Answer rate | Accepted | Ack p95 | Fan-out p95 | Close vs. deadline, p50 / max | Sampled Rust RSS | Max sampled CPU |
| --- | --- | --- | --- | --- | --- | --- |
| `1` | 600 / 600 | 9 ms | 9 ms | −2,985 / −2,976 ms | 100 MB | 17.1% |
| `0.8` | 480 / 480 | 7 ms | 8 ms | +28 / +35 ms | 100 MB | 13.7% |

Both checks used a debug build on macOS arm64. Each run accepted every
expected answer and verified one acknowledgement, one result per answer,
and the vote tally. Both runs had zero rejections and early disconnects.
MIG-10 covers the matched release comparison.

## Verify scoring recovery

Run these commands from the repository root.

```sh
cargo test --locked scoring_survives_process_death_on_both_sides_of_commit
cargo build --locked
pnpm exec tsx scripts/rust-recovery-smoke.ts
```

The Cargo test kills a subprocess just before and just after the scoring commit.
Both cases use a disposable SQLite database and the production scoring function.
Before commit, only the accepted answers survive. After commit, the score rows,
answer logs, scoring claim, and reveal survive together. The restarted timer
processes the expired question once.

The smoke test starts the Rust service with a copy of the legacy fixture.
It submits concurrent answers and host commands, then kills and restarts Rust.
The test checks the original deadline, the rejoin snapshot, and the rejection
of a late answer. After the reveal, it kills and restarts Rust again. It checks
the recovered reveal and verifies one unchanged result per player after finish
retries.

The smoke test also seeds two Bun interruption states. One contains a scoring
claim with an active question. The other contains a locked question with
partial score and log writes. Rust rebuilds the affected totals from completed
answer logs and scores the saved answers in one transaction before startup
accepts connections. A second restart preserves the recovered totals and logs.

For MIG-06, `CLIENTS=150 pnpm loadtest` used the Rust debug build on
loopback. The disposable fixture used four questions with five-second answer
windows and `JITTER_MS=2000`. The burst accepted 600 of 600 expected answers.
The timer run with `ANSWER_RATE=0.8` accepted 480 of 480. Both runs reported
zero rejected answers, missing results, duplicate scores, or early disconnects.

## Verify teacher and public APIs

Run these commands from the repository root.

```sh
cargo build --locked
pnpm exec tsx scripts/rust-api-smoke.ts
```

The smoke test compares legacy quiz, statistics, report, and result responses
with the Bun recording. It checks that teachers can access only their own data.
An active quiz can be deleted after its game ends. A failed quiz update
preserves the previous quiz and questions.

The test checks registration with the registration setting on and off. It
verifies that a separate Argon2 implementation accepts a password hash from Rust. It also checks concurrent
publication, share token reuse after restart, and revocation. The public
response omits player credentials and answer logs. After a quiz edit, a
historical report uses fallback labels for questions that no longer exist.

## Verify uploads and static serving

Run these commands from the repository root.

```sh
cargo build --locked
pnpm exec tsx scripts/rust-media-smoke.ts
```

The Rust check replays the upload and static responses from the legacy contract. It stages a disposable
legacy database, upload directory, and small web bundle on loopback.

The media check verifies teacher authentication and the first multipart
`file` field. It tests empty, oversized, unsupported, corrupt, and
over-resolution images. It also verifies the exact 10 MiB file limit,
byte-for-byte animated GIF delivery, and lossy WebP dimensions. Four uploads
run concurrently. The service reads at most four upload forms at a time and
uses one blocking decoder. The form limit is 11 MiB, including multipart
overhead. The decoder checks the 40-million-pixel limit before full decode.
The service keeps a supported original if conversion increases its size.

The static check verifies Brotli and gzip, cache and MIME headers, HEAD
responses, missing files, and SPA deep links. After a restart without a web
build, the root returns 404 and both old and new upload URLs serve their bytes.

The supported inputs are the portable Bun formats JPEG, PNG, WebP, GIF, and
BMP. Bun uses platform codecs for additional inputs on macOS and Windows.

Start Rust from the repository root to use the existing
`apps/server/uploads` and `apps/web/dist` paths. Set `UPLOAD_DIR` and
`WEB_DIST` to use different paths. Relative paths resolve from the service
working directory.
