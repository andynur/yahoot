import { spawnSync } from "node:child_process";
import { root } from "./local-env";

const result = spawnSync("cargo", ["run", "--locked", "--", "--migrate-only"], {
  cwd: root,
  stdio: "inherit",
});
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
