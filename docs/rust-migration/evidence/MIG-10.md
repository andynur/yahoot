# MIG-10 parity and performance evidence

Run on 3 December 2026 from the integrated MIG-09 baseline over
`9f6732dded2761b1dbe786f8f8ee59cafcff8b69`. All data came from disposable
local fixtures. The overlay SHA-256 was
`5ab04c564acda3239c761d966e02455a10fc577bf650d48ef605a9a0f2c44691`.
The workstation was an arm64 MacBook Pro with Apple M1 Pro,
10 logical CPUs, 16 GiB RAM, and macOS 27.0.1 (26A434). The runtimes were Bun
1.4.4 and Rust 1.100.1. The Rust tests used the default test profile. The
browser, API smoke tests, and classroom comparison used the release binary.

## Gates and contract checks

| Command | Result |
| --- | --- |
| `cargo fmt --check` | Pass |
| `cargo clippy --all-targets -- -D warnings` | Pass |
| `cargo test --locked` | 9 passed, including both sides of the scoring commit |
| `cargo build --locked --release` | Pass |
| `bun install --frozen-lockfile` | Pass |
| `JWT_SECRET=yahoot-mig10-test-only DATABASE_PATH="$PWD/target/mig10/bun-tests.db" bun test` | 71 passed |
| `bun run typecheck` | Pass |
| `bun run check:web` | Pass on the restored committed bundle |
| `bun --no-env-file scripts/rust-bun-compat.ts` | Bun contract replay passed |
| `bun run audit` | Exit 1 on the open Zod advisory below |

Run the release smoke tests from the repository root.

```sh
for check in skeleton teacher game recovery api media ops; do
  bun --no-env-file "scripts/rust-${check}-smoke.ts" target/release/yahoot-server || exit 1
done
```

All seven passed on disposable fixtures. They cover startup, authentication,
host ownership, wire sequencing, scoring, restart recovery, quiz CRUD, reports,
public links, uploads, asset delivery, and ops cookies. The existing fixtures
account for the documented public player IDs and answer validation.

The first Bun test command lacked `JWT_SECRET`. The disposable configuration
above resolved all three import errors. The first bundle check found newer
source modification times in the fresh checkout. The check compares times.
`bun run build:web` passed, including the Zod exclusion check, but generated
different asset names and JavaScript bytes. The uncompressed CSS was
byte-identical. Both JavaScript bundles identify React 19.2.8. A TypeScript
syntax-tree comparison of string literals at least 25 characters long found
only one addition in the rebuild, a scheduler validation warning. Committed
`chunk-x25tr2q8.js` was 284,537 bytes. The Bun 1.4.4 rebuild
`chunk-a928kfvr.js` was 281,434 bytes. Exact JavaScript build reproducibility
remains unverified. The measurements and browser checks used the original
committed bundle after restoration.

## Committed client on Rust

The Orca browser used its iPhone 15 preset at 393 × 852 CSS pixels with touch
input. The projector tab used a 1440 × 900 viewport and the in-app fullscreen
control. Both used the same Rust service for pages, assets, APIs, and
WebSockets on loopback.
The fixture used a 45-second answer window to allow browser reload and rejoin.

```sh
mkdir -p target/mig10
bun --no-env-file scripts/rust-legacy-fixture.ts "$PWD/target/mig10/browser"
sqlite3 target/mig10/browser/legacy.db \
  'update questions set time_limit_seconds = 45 where position = 0;'
JWT_SECRET=yahoot-mig10-browser-only BIND_HOST=127.0.0.1 PORT=34108 \
DATABASE_PATH="$PWD/target/mig10/browser/legacy.db" \
UPLOAD_DIR="$PWD/target/mig10/browser/uploads" WEB_DIST="$PWD/apps/web/dist" \
ALLOW_REGISTRATION=0 NODE_ENV=production target/release/yahoot-server
```

1. Open `/host` and sign in as `teacher@example.test` with the fixture password.
   Edit the quiz title and save it as `Fixture Quiz MIG-10`.
2. Host the quiz and enter fullscreen. Open `/play` in the phone tab. Enter the
   displayed PIN and join as `MIG10 Phone` with the panda avatar. The projector
   shows one player and the matching name. The phone shows “You're in!”.
3. Start the question. Both screens show the lead-in. Reload the phone and
   re-enter the PIN. The phone recovers its name, avatar, and active question.
4. Choose Triangle. The phone shows “Correct!” and 903 points. The projector
   shows one vote for Triangle and zero for Square. Advance through Scoreboard
   to Finish game. The podium shows 903, and the phone shows first place.
5. Publish the result, open the public URL, and verify the name, rank, and score.
   Withdraw the link and reload the public URL. The page shows “Nothing here”.
   The teacher report list contains the new result and the legacy shared game.
   Open the new report. Its standings show rank 1, 1/1 correct, and 903 points.
6. Return to the dashboard and create a second lobby. Reload the projector.
   The same PIN appears, and fullscreen can be enabled again. Close the
   lobby through the confirmation dialog. SQLite records it as ended.

The projector scoreboard snapshot caught the existing count-up animation at
902. The score reached 903 on the podium, the phone, the public report, and
SQLite. The database held one ended session and one result for the browser
game, with rank 1, one correct answer, one answer log, and no live game.
The share token was null after revocation. SQLite `quick_check` returned `ok`.

- [Phone reveal](mig-10-phone-reveal.png)
- [Projector reveal](mig-10-projector-reveal.png)

The browser run used emulated hardware and one player. Physical phones,
projector hardware, audio output, and classroom network conditions remain
unverified. The automated recovery tests cover process failure.

## Matched classroom runs

The [recorded load driver](mig-10-load.sh.txt) ran on the migration baseline. It
created its run directory under `target`, builds one SQLite and media fixture,
then takes a new copy for each case. Both servers served the committed bundle
and the same GIF. The script checks the GIF bytes over HTTP in each run.
Use `MIG10_PORT` to select a free loopback port if 34107 is occupied.

Each run uses 150 players and the four demo questions with five-second answer
windows. The driver spreads the selected answers across a 2,000 ms random
window after the lead-in. Answer rate `1` sends 150 answers per question and
triggers early close. Answer rate `0.8` sends 120 and waits for the deadline.
The runs alternate engine order and use a fresh process on the same port.
The database and GIF SHA-256 values for this run are in the raw output.

The driver computes acknowledgement round trips on the load client. Fan-out
is the time from the host command to the last player receiving the question.
There are four fan-out and close samples per case, so their p95 is the maximum.
Close offset is the time the host receives the reveal minus the deadline.
RSS uses MiB. The reported CPU and RSS maxima use `ps` samples after each
answer burst. These spot samples can miss peaks. The clients and server shared
one host and used plain WebSockets over loopback.

| Run | Server | Answer rate | Accepted | Ack p95 / max (ms) | Fan-out p95 (ms) | Close offset p50 / max (ms) | Max sampled RSS | Max sampled CPU |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Bun | 1 | 600 / 600 | 5 / 41 | 5 | −2976 / −2966 | 126 | 15.3% |
| 1 | Rust | 1 | 600 / 600 | 5 / 20 | 5 | −2986 / −2969 | 99 | 7.1% |
| 1 | Rust | 0.8 | 480 / 480 | 4 / 8 | 10 | +17 / +20 | 99 | 4.4% |
| 1 | Bun | 0.8 | 480 / 480 | 5 / 17 | 5 | +22 / +36 | 124 | 8.4% |
| 2 | Rust | 1 | 600 / 600 | 4 / 20 | 5 | −2985 / −2977 | 99 | 8.9% |
| 2 | Bun | 1 | 600 / 600 | 5 / 28 | 4 | −3015 / −2967 | 126 | 9.5% |
| 2 | Bun | 0.8 | 480 / 480 | 5 / 16 | 6 | +31 / +33 | 125 | 7.9% |
| 2 | Rust | 0.8 | 480 / 480 | 4 / 12 | 9 | +16 / +17 | 99 | 5.5% |

All eight runs received one acknowledgement and one result per selected
answer. There were zero rejections, missing acknowledgements, missing or
duplicate results, premature socket closes, or vote-tally mismatches.
Each ended game saved 150 unique player rows and ranks. SQLite held the
expected 600 or 480 distinct player answers, with zero score sum mismatches.
All eight databases passed `quick_check` and had zero live games after finish.

Rust matched or improved p95 acknowledgement latency. Its sampled RSS was
99 MiB versus 124–126 MiB for Bun. Rust's sampled CPU maximum was lower in
each pair. In timer runs Rust delivered the latest reveal 17–20 ms after
the deadline, compared with 33–36 ms for Bun.

[Raw classroom results](mig-10-load-results.txt)

### Latency investigation

The load driver polls completion of the lobby join every 50 ms. It reported
51–103 ms for Rust and 53 ms for Bun. A diagnostic copy of the driver recorded
each player's first private snapshot from the time the driver sent the join
burst. It stopped after the first question reached all clients. Three fresh
150-player lobbies per runtime measured join p95 of 47–52 ms on Rust and
35–37 ms on Bun. First-question fan-out was 1–2 ms on Rust and 1 ms on Bun.
This confirms a modest Rust join delay and explains why the stock progress
line sometimes adds an entire 50 ms poll interval. Rust serializes joins on
the SQLite worker, builds ranked snapshots, and hashes public player IDs.
Both backends rank players to build the snapshots. The probe did not isolate
the individual cost of each operation.

Rust's timer-run fan-out was 9–10 ms at p95, versus 5–6 ms for Bun.
The slowest Rust round was question 4 in both runs. A separate timer-close
pair split the fan-out at the server clock sample, calculated as
`question.startsAt - 5000`. Question 4 took 2 ms before the clock sample
and 6 ms from the sample to the last receipt on Rust. Bun took 3 ms and
3 ms. The sample precedes snapshot save and publish in both servers.
This places the extra time after the clock sample in that run. This interval
includes snapshot persistence, socket delivery, and client scheduling.
The probe had one sample per question, so it cannot attribute the delay to
an individual operation. Both probe games saved all 480 answers.

Rust reached all 150 players within 10 ms in each measured round and passed
every scoring and persistence check. The game retains its five-second
lead-in from the server clock sample. Record the join and fan-out differences
for staging, where the host, device, and network can differ.

## Open release concern

`bun run audit` reported one high-severity advisory on locked `zod@4.5.1`,
[GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5).
Treat it as an open release concern for the Bun backend and rollback path.
Staging cutover and rollback rehearsal remain open under MIG-11.
