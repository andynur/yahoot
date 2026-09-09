import { describe, expect, test } from "bun:test";
import { formatDate, formatDayMonth, formatPin, formatWhen } from "./format";

// Local time, so the assertions below read the same clock the component does.
const NINTH = new Date(2026, 8, 9, 21, 33, 53).toISOString();
const FIRST = new Date(2026, 0, 1, 7, 5, 0).toISOString();

describe("dates", () => {
  test("day is zero-padded and the month is spelled, never numeric", () => {
    // The browser locale used to decide this, so the same report read
    // "Sep 9, 2026" on one laptop and "09/09/2026" on the next.
    expect(formatDate(NINTH)).toBe("09 Sep 2026");
    expect(formatDayMonth(NINTH)).toBe("09 Sep");
  });

  test("a single-digit month and hour still pad", () => {
    expect(formatWhen(FIRST)).toBe("01 Jan 2026, 07:05");
  });

  test("the clock is 24-hour, with no seconds", () => {
    expect(formatWhen(NINTH)).toBe("09 Sep 2026, 21:33");
  });

  test("a missing or unparseable date is a dash, not 'Invalid Date'", () => {
    expect(formatDate(null)).toBe("—");
    expect(formatWhen("not a date")).toBe("—");
  });
});

describe("formatPin", () => {
  test("groups a six-digit PIN the way the projector shows it", () => {
    expect(formatPin("502239")).toBe("502 239");
  });

  test("leaves anything else alone", () => {
    expect(formatPin("42")).toBe("42");
  });
});
