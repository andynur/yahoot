---
name: yahoot-engineering
description: Implement or diagnose Yahoot backend, SQLite, WebSocket, live-game, timing, scoring, upload, or dependency changes. Use for apps/server and packages/shared realtime work; skip pure UI styling and documentation-only tasks.
---

# Yahoot Engineering

Make the smallest change that preserves the server-authoritative, Rust architecture. Inspect the target code and adjacent tests before editing.

Read only the reference needed for the task:

- Server APIs, SQLite, migrations, uploads, authentication, or dependencies: read [Rust stack](references/rust-stack.md).
- A WebSocket message, topic, payload, reducer event, or socket limit: read [Realtime protocol](references/realtime-protocol.md).
- State transitions, question timing, scoring, lifecycle, recovery, or leaderboard behavior: read [Game flow](references/game-flow.md).

If a change spans concerns, read the relevant references in that order. Treat current source and installed Rust dependencies as authoritative if a reference has drifted.

Preserve these cross-cutting invariants:

- The server is authoritative for time, score, state transitions, and validation.
- Live state survives restart in SQLite `live_*` tables; process memory may hold only reconstructible timers.
- Shared WebSocket schemas are defined before server and web consumers.
- Runtime imports from `@shared/protocol` or `zod` must not reach `apps/web`.
- Avoid new dependencies when the standard library or an existing helper already provides the capability.

Run the focused tests first, then `pnpm test` and `pnpm typecheck`. For changes affecting fan-out, timing, scoring, recovery, or concurrency, also run an appropriate `pnpm loadtest` scenario when the required local database/server is available. Report unavailable runtime validation explicitly.
