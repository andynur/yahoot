/** Central env access. Throws loudly at boot if a required var is missing. */
import { isAbsolute, resolve } from "node:path";

/**
 * The repo root, derived from this file rather than from `process.cwd()`.
 *
 * It matters: `bun dev` starts the server with its cwd at apps/server, while
 * `bun run db:seed` runs from the repo root. A relative DATABASE_PATH resolved
 * against the cwd therefore means two *different* database files — the seed
 * lands somewhere the server never opens, and logging in fails with no clue
 * why. Anchoring here makes "./data/yahoot.db" mean one file, always.
 */
const REPO_ROOT = resolve(import.meta.dir, "../..");

function resolveFromRepo(path: string): string {
  return isAbsolute(path) ? path : resolve(REPO_ROOT, path);
}

function required(name: string): string {
  const value = process.env[name];
  if (!value)
    throw new Error(`Missing required env var: ${name} (see .env.example)`);
  return value;
}

const FALSEY = ["0", "false", "no", "off"];

/**
 * Reads a boolean env var the way people actually write one.
 *
 * Exported for its test: a truthiness check on the raw string would read
 * `ALLOW_REGISTRATION=false` as *enabled*, quietly leaving sign-up open on the
 * deployment that took the trouble to close it.
 */
export function parseFlag(raw: string | undefined, fallback: boolean): boolean {
  const value = raw?.trim().toLowerCase();
  if (value === undefined || value === "") return fallback;
  return !FALSEY.includes(value);
}

const flag = (name: string, fallback: boolean) =>
  parseFlag(process.env[name], fallback);

export const env = {
  /**
   * Path to the SQLite file. One file holds accounts, quizzes, results and live
   * game state — back it up by copying it. In Docker this must sit on a volume.
   */
  DATABASE_PATH: resolveFromRepo(
    process.env.DATABASE_PATH ?? "./data/yahoot.db",
  ),
  JWT_SECRET: required("JWT_SECRET"),
  // PORT is what most PaaS hosts (Easypanel, Railway, Fly…) inject.
  SERVER_PORT: Number(process.env.PORT ?? process.env.SERVER_PORT ?? 3020),
  /** Set to 127.0.0.1 when Caddy is the only public ingress. */
  BIND_HOST: process.env.BIND_HOST,
  /** Bcrypt or Argon2 hash of the separate operations-dashboard password. */
  OPS_PASSWORD_HASH: process.env.OPS_PASSWORD_HASH,
  /** Set to "production" in the container; tightens CORS. */
  NODE_ENV: process.env.NODE_ENV ?? "development",
  IS_PRODUCTION: (process.env.NODE_ENV ?? "development") === "production",
  /** Origin the browser app is served from — used for dev CORS. */
  WEB_ORIGIN: process.env.WEB_ORIGIN ?? "http://localhost:3001",
  /**
   * Whether a visitor may create a teacher account.
   *
   * A deployment handed out to a class is read by students, and an open sign-up
   * form lets any of them become a host — mint PINs, open the quiz editor, read
   * every past result. Set `ALLOW_REGISTRATION=0` once the staff accounts exist
   * and the server refuses new ones; the client then also stops advertising the
   * teacher entrance, since with sign-up closed it is a door only staff can use.
   *
   * Defaults to open: a fresh install has no accounts at all, and a default that
   * locked the first teacher out would be a worse trap than the one it prevents.
   */
  ALLOW_REGISTRATION: flag("ALLOW_REGISTRATION", true),
} as const;
