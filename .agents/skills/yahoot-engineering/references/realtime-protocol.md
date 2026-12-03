# Realtime Protocol

Every message is defined in `packages/shared/protocol.ts` in the `ClientToServer` or `ServerToClient` discriminated union.

For a protocol change:

1. Add or update the Zod schema, union member, and inferred type.
2. Update server handling or publishing through `apps/server-rust/src/realtime.rs`.
3. Update the web sender or reducer in `apps/web/src/useGameSocket.ts`.
4. Add focused protocol and behavior tests.

Inbound frames must pass `parseClientMessage`/`safeParse`. Do not hand-build untyped JSON messages. In browser code, import runtime-safe values from `@shared/wire` and use `import type` for protocol types so Zod stays out of the bundle.

Choose one topic per message:

- `<pin>`: public game events for the room.
- `host:<pin>`: projector-only events such as per-answer counts.
- `player:<id>`: private player state.

Never broadcast a per-player event to the room; it creates quadratic fan-out. `QUESTION_SHOWN` carries an absolute server `deadline`, not a duration. Never reveal the correct answer in a player-facing message before `QUESTION_CLOSED`.

Preserve the limits in `apps/server-rust/src/realtime.rs`: 16 KB inbound payload, 60-second idle timeout, 1 MB backpressure limit, and close on backpressure. Revisit a limit only with measured payload or load-test evidence.
