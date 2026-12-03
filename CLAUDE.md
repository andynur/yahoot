# Yahoot development

Follow [AGENTS.md](AGENTS.md) for repository rules and verification.
The backend uses Rust, Axum, and SQLite. The client uses React and Vite.
Use pnpm for the TypeScript workspace and Cargo for the server.

The server owns game time, validation, scoring, and persistence. Keep browser
runtime values in `packages/shared/wire.ts`. Keep database migrations in
`apps/server-rust/migrations/` and preserve the names of applied migrations.
