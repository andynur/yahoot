import { beforeEach, describe, expect, it } from "bun:test";
import {
  clientKey,
  isThrottled,
  recordFailure,
  recordSuccess,
  reset,
  retryAfterSeconds,
} from "./ratelimit";

const req = (headers: Record<string, string> = {}) =>
  new Request("http://localhost/api/auth/login", { method: "POST", headers });

beforeEach(reset);

describe("clientKey", () => {
  it("prefers the left-most forwarded address", () => {
    // Caddy appends, so the original client is first and the proxies follow.
    const key = clientKey(
      req({ "x-forwarded-for": "203.0.113.7, 10.0.0.1" }),
      "127.0.0.1",
    );
    expect(key).toBe("203.0.113.7");
  });

  it("falls back to the socket address when unproxied", () => {
    expect(clientKey(req(), "198.51.100.4")).toBe("198.51.100.4");
  });

  it("never returns an empty key", () => {
    expect(clientKey(req({ "x-forwarded-for": "  " }), null)).toBe("unknown");
  });
});

describe("throttle", () => {
  it("allows a run of wrong guesses, then refuses", () => {
    for (let i = 0; i < 10; i++) {
      expect(isThrottled("ip")).toBe(false);
      recordFailure("ip");
    }
    expect(isThrottled("ip")).toBe(true);
    expect(retryAfterSeconds("ip")).toBeGreaterThan(0);
  });

  it("clears on success, so a typo never strands a teacher", () => {
    for (let i = 0; i < 9; i++) recordFailure("ip");
    recordSuccess("ip");
    for (let i = 0; i < 9; i++) recordFailure("ip");
    expect(isThrottled("ip")).toBe(false);
  });

  it("keeps addresses independent", () => {
    for (let i = 0; i < 10; i++) recordFailure("attacker");
    expect(isThrottled("attacker")).toBe(true);
    expect(isThrottled("teacher")).toBe(false);
  });

  it("reports no wait for an address it has never seen", () => {
    expect(retryAfterSeconds("stranger")).toBe(0);
  });
});
