import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { root } from "./local-env";

const webRoot = resolve(root, "apps/web");
const requireWeb = createRequire(resolve(webRoot, "package.json"));
const vite = resolve(
  dirname(requireWeb.resolve("vite/package.json")),
  "bin/vite.js",
);
const services = [
  spawn("cargo", ["run", "--locked"], { cwd: root, stdio: "inherit" }),
  spawn(process.execPath, [vite], { cwd: webRoot, stdio: "inherit" }),
];

function stop(signal: NodeJS.Signals) {
  for (const service of services) {
    if (service.exitCode === null && service.signalCode === null)
      service.kill(signal);
  }
}

process.once("SIGINT", () => stop("SIGINT"));
process.once("SIGTERM", () => stop("SIGTERM"));
const exited = services.map((service) => once(service, "close"));
try {
  const [code] = await Promise.race(exited);
  process.exitCode = code ?? 0;
} finally {
  stop("SIGTERM");
  await Promise.allSettled(exited);
}
