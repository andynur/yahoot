import { expect, test } from "bun:test";
import {
  clearOpsSessionCookie,
  createOpsSessionCookie,
  hasOpsSession,
} from "./ops-auth";

test("operations sessions are signed, short-lived cookies", () => {
  const header = createOpsSessionCookie();
  const cookie = header.split(";")[0]!;

  expect(
    hasOpsSession(new Request("http://localhost", { headers: { cookie } })),
  ).toBe(true);
  expect(
    hasOpsSession(
      new Request("http://localhost", {
        headers: { cookie: `${cookie}tampered` },
      }),
    ),
  ).toBe(false);
  expect(clearOpsSessionCookie()).toContain("Max-Age=0");
});
