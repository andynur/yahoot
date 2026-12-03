# Rust service

The Axum router lives in `apps/server-rust/src/main.rs`. The service uses one
SQLite worker with a bounded queue and WAL. Open SQLite through `db.rs`.
Keep existing migration names in `apps/server-rust/migrations/`. Add numbered
files for new changes. Do not edit migrations that have already run.

Scope teacher routes to the authenticated owner. Validate inputs before writes
and map expected errors to JSON responses. Keep slow password and image work
off the async runtime and within the existing worker limits.

Run the targeted Rust tests and the matching smoke test. Use the checked-in
legacy fixtures to verify published response shapes and old databases.
