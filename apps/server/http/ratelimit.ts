/**
 * Failed-login throttle.
 *
 * Sign-up can be closed (ALLOW_REGISTRATION=0) and SSH is behind fail2ban, but
 * `/api/auth/login` still takes unlimited guesses over HTTPS — fail2ban watches
 * the journal, not this server's 401s. Bun.password.hash is deliberately slow,
 * so a spray also costs real CPU on a box that is meant to be running a game.
 *
 * Deliberately in process memory, not SQLite. Rule 2 of the architecture is
 * about *game* state, which must survive a restart mid-question; a throttle
 * that forgets on restart just gives an attacker their attempts back, and
 * writing every wrong password to disk would hand them an I/O amplifier.
 */

/** Attempts allowed from one address before it has to wait. */
const MAX_FAILURES = 10;
/** How long a run of failures is remembered. */
const WINDOW_MS = 15 * 60_000;
/** Never track more addresses than this — a spoofed-IP flood must not OOM us. */
const MAX_TRACKED = 10_000;

interface Bucket {
  failures: number;
  /** When the window opened; the whole bucket expires WINDOW_MS after it. */
  since: number;
}

const buckets = new Map<string, Bucket>();

function sweep(now: number): void {
  for (const [key, bucket] of buckets) {
    if (now - bucket.since > WINDOW_MS) buckets.delete(key);
  }
}

/**
 * The client address, as seen through Caddy.
 *
 * Behind the proxy every socket appears to come from 127.0.0.1, so the
 * left-most X-Forwarded-For entry is the only thing that distinguishes callers.
 * That header is client-controlled and trivially spoofed — which is why it is
 * used *only* to spread rate-limit buckets, never for authentication, and why
 * the map is capped.
 */
export function clientKey(req: Request, socketAddress: string | null): string {
  const forwarded = req.headers.get("x-forwarded-for");
  const first = forwarded?.split(",")[0]?.trim();
  return first || socketAddress || "unknown";
}

/** True when this address has spent its attempts and should be refused. */
export function isThrottled(key: string): boolean {
  const bucket = buckets.get(key);
  if (!bucket) return false;
  if (Date.now() - bucket.since > WINDOW_MS) {
    buckets.delete(key);
    return false;
  }
  return bucket.failures >= MAX_FAILURES;
}

/** Seconds until this address may try again. */
export function retryAfterSeconds(key: string): number {
  const bucket = buckets.get(key);
  if (!bucket) return 0;
  return Math.max(1, Math.ceil((bucket.since + WINDOW_MS - Date.now()) / 1000));
}

export function recordFailure(key: string): void {
  const now = Date.now();
  if (buckets.size > MAX_TRACKED) sweep(now);
  // Still full of live buckets after a sweep: drop this one rather than grow.
  if (buckets.size > MAX_TRACKED) return;

  const bucket = buckets.get(key);
  if (!bucket || now - bucket.since > WINDOW_MS) {
    buckets.set(key, { failures: 1, since: now });
    return;
  }
  bucket.failures += 1;
}

/** A correct password clears the record, so a typo never strands a teacher. */
export function recordSuccess(key: string): void {
  buckets.delete(key);
}

/** Test seam — the module is otherwise process-wide state. */
export function reset(): void {
  buckets.clear();
}
