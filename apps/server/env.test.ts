import { describe, expect, it } from "bun:test";
import { parseFlag } from "./env";

describe("parseFlag", () => {
  it("falls back when the variable is unset or blank", () => {
    expect(parseFlag(undefined, true)).toBe(true);
    expect(parseFlag(undefined, false)).toBe(false);
    expect(parseFlag("", true)).toBe(true);
    expect(parseFlag("   ", false)).toBe(false);
  });

  it("reads the spellings people write for off", () => {
    // The whole point: a plain truthiness check would call every one of these
    // enabled, and leave sign-up open on a server meant to be closed.
    for (const off of ["0", "false", "no", "off", "FALSE", " Off "]) {
      expect(parseFlag(off, true)).toBe(false);
    }
  });

  it("treats anything else as on", () => {
    for (const on of ["1", "true", "yes", "on", "TRUE"]) {
      expect(parseFlag(on, false)).toBe(true);
    }
  });
});
