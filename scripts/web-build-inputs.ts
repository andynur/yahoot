import { createHash } from "node:crypto";
import { glob, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

export async function webInputHash() {
  const paths = [
    "package.json",
    "pnpm-lock.yaml",
    "tsconfig.base.json",
    "tsconfig.json",
    "apps/web/index.html",
    "apps/web/package.json",
    "apps/web/vite.config.ts",
    "scripts/web-build-inputs.ts",
  ];
  for await (const path of glob(["apps/web/src/**/*", "packages/shared/*.ts"], {
    cwd: root,
  })) {
    if (/\.[a-z0-9]+$/i.test(path) && !path.endsWith(".test.ts"))
      paths.push(path);
  }
  const hash = createHash("sha256");
  for (const path of paths.sort()) {
    hash.update(path).update("\0");
    hash.update(await readFile(join(root, path))).update("\0");
  }
  return hash.digest("hex");
}
