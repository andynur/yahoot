# Repository Guidelines

## Project Structure & Architecture

Yahoot is a Bun 1.4+ TypeScript workspace. `apps/server/` contains the HTTP/WebSocket service, SQLite migrations, and game engine. `apps/web/` is the React client; screens live in `src/views/` and reusable UI in `src/components/`. `packages/shared/` holds protocol, wire-safe values, and scoring. `apps/web/dist/` is committed production output; `data/` and uploads remain untracked.

The server owns time, scoring, validation, and live state. Define WebSocket payloads in `packages/shared/protocol.ts`. Browser runtime values must come from `packages/shared/wire.ts` so Zod is not bundled.

## Agent Workflow & Context

Keep changes focused and preserve unrelated worktree changes. Do not commit, push, migrate a shared database, or deploy unless explicitly requested. Load context conditionally:

- UI work: read `DESIGN.md`.
- Deployment work: read `DEPLOY.md` and `deploy/README.md`.
- Backend, realtime, game-flow, UI, and review tasks: use the matching `.agents/skills/` skill and load only its relevant references.

Use the [Karpathy coding guidelines](.agents/skills/karpathy-guidelines/SKILL.md) when writing, reviewing, or refactoring code. State material assumptions, keep the change small, and verify the expected result. Resolve routine choices with repository evidence.

Use the [ASD-STE100 writing skill](.agents/skills/simplified-technical-english/SKILL.md) for technical documentation. Apply the Anti Slop skills through [Yahoot UI](.agents/skills/yahoot-ui/SKILL.md) on UI tasks. Follow `DESIGN.md` for Yahoot's design and use the upstream skills as review guidance. See [skill sources](.agents/skills/UPSTREAM.md) for the versions in this repository.

For Rust migration work, read the [PRD](docs/rust-migration/PRD.md) and [task list](docs/rust-migration/TASKS.md). The Bun server is the reference implementation during the migration.

Inspect relevant code and adjacent tests before editing. Distinguish local checks from browser, database, load-test, and deployed verification.

## Development, Build, and Checks

Use Bun from the repository root:

```bash
bun install                         # install workspace dependencies
cp .env.example .env                # configure local secrets and SQLite path
bun run db:migrate && bun run db:seed
bun dev                             # watch server and React app
bun test                            # run all Bun unit tests
bun run typecheck                   # strict TypeScript check
bun run build:web && bun run check:web  # rebuild and verify committed web bundle
```

Run `CLIENTS=150 bun run loadtest` when changing real-time game flow. Run `bun run audit` for dependency changes.

## Style, Naming, and Tests

Use strict TypeScript, four-space indentation, double quotes, and semicolons. Use PascalCase components, camelCase functions/variables, and migrations such as `003_add_sessions.sql`. Format with `bun run format`.

Write all Markdown, technical documentation, code comments, docblocks, commit messages, and PR text in English. Indonesian is allowed only as intentional user-facing localization or test data that verifies localized behavior.

Keep tests adjacent as `*.test.ts`. Add focused coverage for changed behavior, then run `bun test` and `bun run typecheck`.

## Commits, Pull Requests, and Security

Use Conventional Commits, for example `feat(host): improve question view` or `chore(web): rebuild bundle`. Keep commits narrow. PRs must explain behavior changes, link relevant issues, list checks, and include UI screenshots. Changes under `apps/web/src/` must include regenerated `apps/web/dist/` output.

Never commit `.env`, SQLite data, or uploads. Use a unique `JWT_SECRET`; review `DATABASE_PATH`, CORS, and registration settings before deployment. The service is single-process because WebSocket pub/sub is process-local.
