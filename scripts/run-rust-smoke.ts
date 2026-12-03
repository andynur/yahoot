import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const binary = resolve(process.argv[2] ?? "target/debug/yahoot-server");
for (const check of [
  "skeleton",
  "teacher",
  "game",
  "recovery",
  "api",
  "media",
  "ops",
]) {
  const result = spawnSync(
    "pnpm",
    ["exec", "tsx", `scripts/rust-${check}-smoke.ts`, binary],
    {
      stdio: "inherit",
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
