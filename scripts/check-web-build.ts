import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webInputHash } from "./web-build-inputs";

const dist = new URL("../apps/web/dist/", import.meta.url);
const expected = await readFile(new URL(".source-sha256", dist), "utf8").catch(
  () => "",
);
assert.equal(
  expected.trim(),
  await webInputHash(),
  "Run pnpm build:web and commit apps/web/dist.",
);
const html = await readFile(new URL("index.html", dist), "utf8");
const assets = [
  ...html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.(?:js|css))"/g),
];
assert(
  assets.some(([, path]) => path?.endsWith(".js")),
  "Missing JavaScript entry point",
);
assert(
  assets.some(([, path]) => path?.endsWith(".css")),
  "Missing CSS entry point",
);
for (const [, path] of assets) await readFile(new URL(path!.slice(1), dist));
console.log("Web bundle matches the workspace sources.");
