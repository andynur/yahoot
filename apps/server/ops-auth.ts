/**
 * Operations access is separate from teacher access. The password stays
 * server-side; a successful login receives a signed HttpOnly cookie.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "./env";

const COOKIE_NAME = "yahoot_ops";
const SESSION_MS = 12 * 60 * 60_000;

function signature(expiresAt: number): string {
  return createHmac("sha256", env.JWT_SECRET)
    .update(`yahoot-ops:${expiresAt}`)
    .digest("base64url");
}

function readCookie(req: Request, name: string): string | null {
  const cookies = req.headers.get("cookie");
  if (!cookies) return null;
  for (const value of cookies.split(";")) {
    const [key, ...rest] = value.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}

export function hasOpsSession(req: Request): boolean {
  const value = readCookie(req, COOKIE_NAME);
  if (!value) return false;

  const [expiresRaw, received] = value.split(".");
  const expiresAt = Number(expiresRaw);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || !received)
    return false;

  const expected = signature(expiresAt);
  const actualBytes = Buffer.from(received);
  const expectedBytes = Buffer.from(expected);
  return (
    actualBytes.length === expectedBytes.length &&
    timingSafeEqual(actualBytes, expectedBytes)
  );
}

export function createOpsSessionCookie(now = Date.now()): string {
  const expiresAt = now + SESSION_MS;
  return `${COOKIE_NAME}=${expiresAt}.${signature(expiresAt)}; Path=/api/ops; Max-Age=${Math.floor(
    SESSION_MS / 1000,
  )}; HttpOnly; Secure; SameSite=Strict`;
}

export function clearOpsSessionCookie(): string {
  return `${COOKIE_NAME}=; Path=/api/ops; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;
}
