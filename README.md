# Yahoot

Yahoot is a live classroom quiz. The teacher hosts on a projector. Players
join on their phones with a PIN.

The Rust service serves the React client, HTTP API, uploads, and WebSocket
connections from one origin. SQLite stores accounts, quizzes, live games, and
results. Run one server process for each database.

![The Yahoot join screen](docs/screenshot-home.webp)

## Features

**For the teacher**

- Quiz editor with two question kinds: multiple choice (2–6 answers) and
  true/false
- Optional media per question: an image (uploaded or linked) or an embedded
  YouTube clip
- Per-quiz defaults — time limit, points, and a backdrop theme with live preview
- Import questions from CSV
- Host view for the projector: PIN, live answer count, reveal, leaderboard
- Per-session reports, exportable as CSV
- Share the final podium: one press copies a ready-made image plus a text recap
  and publishes the scoreboard at a public link

**For students**

- Join with a PIN — no account, no install, no app store
- Nickname is optional; skip it and get a random one
- Pick an animal avatar
- Speed-weighted scoring, rank-change arrows (▲3 / ▼1), emoji reactions, podium
- Look the scoreboard up again later from the link the teacher shared

**For whoever runs it**

- One SQLite file holds accounts, quizzes, results **and** live game state —
  back it up with SQLite’s backup command
- A restart mid-game does not lose the session
- Migrations apply automatically on boot, idempotently
- Structured JSON logs, and a health check that actually queries the database

## Develop locally

Install Rustup, Node.js 24.14 or later, and the pnpm version pinned in
`package.json`. Rustup selects the toolchain in `rust-toolchain.toml`.

```sh
pnpm install --frozen-lockfile
cp .env.example .env
pnpm db:seed
pnpm dev
```

Set a local `JWT_SECRET` in `.env`. Open `http://localhost:3001`. The demo
account is `demo@example.com` with password `demo1234`. The seed command
applies pending migrations. Use `pnpm db:migrate` to apply migrations without
demo data. Vite reloads client changes. Restart `pnpm dev` after Rust changes.

```sh
pnpm typecheck
pnpm test
cargo build --locked
pnpm test:smoke
pnpm build:web
pnpm check:web
pnpm audit
```

The deployment package uses the committed bundle in `apps/web/dist`. Rebuild
it when web sources or build dependencies change. The build creates Brotli
and gzip variants and checks that the bundle omits Zod and demo credentials.

## Classroom load test

Run `CLIENTS=150 pnpm loadtest` against a local seeded game. Use `TARGET`
to select a different service. See the [migration measurements](docs/rust-migration/evidence/MIG-10.md)
for the matched baseline.

## Deploy

See [deployment](DEPLOY.md) for the Linux package, container, and systemd setup.
See the [migration record](docs/rust-migration/TASKS.md) for staging and
production cutover status.
