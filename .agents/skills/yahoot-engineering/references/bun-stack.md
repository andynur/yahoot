# Bun-Native Stack

Use Bun 1.4.x as runtime, package manager, bundler, test runner, HTTP server, and WebSocket implementation. Check installed types before relying on newer API examples.

## Boundaries

- HTTP, static files, and WebSocket upgrades share the single `Bun.serve` in `apps/server/index.ts`.
- Typed publishing and direct sends go through `apps/server/bus.ts`.
- Only `apps/server/db/db.ts` constructs the `bun:sqlite` database. Use its `all`, `get`, `run`, `tx`, `toJson`, and `fromJson` helpers.
- SQL values use parameters; never interpolate values into a statement. Database calls are synchronous and need no promise wrapper.
- Add numbered migrations as `apps/server/db/migrations/NNN_name.sql`; never edit an applied migration. `DATABASE_PATH` resolves from the repository root.
- Image validation and re-encoding belong in `apps/server/http/images.ts`. Preserve serialized decoding and GIF pass-through behavior.
- Passwords use `Bun.password`; environment files are loaded by Bun.

Do not add Express, Hono, Fastify, Socket.IO, `ws`, PostgreSQL clients, Prisma, Drizzle, Redis clients, Vite, Webpack, Sharp, bcrypt, argon2, or dotenv. Confirm that an existing Bun-native path cannot solve the requirement before proposing any new production dependency.

Teacher REST routes require authentication and ownership checks. Parse untrusted inputs with the existing Zod schemas, map expected failures to deliberate status codes, and never expose secrets or server environment values to the browser.
