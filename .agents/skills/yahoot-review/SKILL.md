---
name: yahoot-review
description: Perform a read-only review or pre-merge readiness audit of Yahoot changes against repository-specific correctness, security, realtime, and bundle rules. Use when the user asks for review, audit, or readiness; do not activate merely because implementation work occurred.
---

# Yahoot Review

Review only; do not edit unless the user separately asks for fixes. Start with the changed files, then inspect only directly affected code and tests. Report actionable findings first with severity and `file:line`; omit style preferences already handled by formatting.

Check these repository-specific risks:

1. Time, late-answer decisions, scoring, and state transitions remain server-authoritative.
2. In-game writes use `live_*` tables; durable result writes occur only during the established end-game transaction.
3. Live state is not stored in a module-level map/object; reconstructible timer handles are the exception.
4. WebSocket messages are shared Zod schemas, inbound data is parsed, topics preserve privacy, and fan-out is not quadratic.
5. Existing Rust facilities and bounded worker limits remain in use.
6. Browser runtime code does not import Zod or runtime values from `@shared/protocol`.
7. Teacher routes enforce authentication and ownership; secrets and rejoin credentials do not leak through public responses.
8. Video remains YouTube-only, and image handling retains validation, size controls, and safe storage behavior.
9. UI changes follow `DESIGN.md`, remain responsive/accessibile, and include a fresh `apps/web/dist/` build.

Confirm tests target the changed behavior. State exactly which checks were run versus inferred. End with `READY` when there are no findings, or `CHANGES NEEDED` with the finding count.
