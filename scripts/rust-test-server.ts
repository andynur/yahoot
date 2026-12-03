import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const root = resolve(import.meta.dirname, "..");
const binary = resolve(
  process.argv[2] ?? join(root, "target/debug/yahoot-server"),
);

export async function withRustServer(
  databasePath: string,
  secret: string,
  check: (base: string, crash: () => Promise<void>) => Promise<void>,
  allowRegistration = false,
) {
  const server = spawn(binary, {
    cwd: root,
    env: {
      ...process.env,
      BIND_HOST: "127.0.0.1",
      JWT_SECRET: secret,
      PORT: "0",
      SERVER_PORT: "invalid",
      DATABASE_PATH: databasePath,
      ALLOW_REGISTRATION: allowRegistration ? "on" : " off ",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(server, "close");
  const startup = setTimeout(() => server.kill("SIGKILL"), 10000);
  const lines = createInterface({ input: server.stdout });
  let output = "";
  let base: string | undefined;
  try {
    for await (const line of lines) {
      output += `${line}\n`;
      const log = JSON.parse(line);
      if (log.event === "server_listening") {
        assert.match(log.address, /^127\.0\.0\.1:\d+$/);
        base = `http://${log.address}`;
        break;
      }
    }
    assert(base, `Rust service did not start on loopback\n${output}`);
    clearTimeout(startup);
    server.stdout.resume();
    await check(base, async () => {
      server.kill("SIGKILL");
      const [, signal] = await exited;
      assert.equal(signal, "SIGKILL");
    });
  } finally {
    clearTimeout(startup);
    lines.close();
    if (server.exitCode === null && server.signalCode === null) {
      server.kill("SIGTERM");
      const stop = setTimeout(() => server.kill("SIGKILL"), 5000);
      try {
        const [code] = await exited;
        assert.equal(
          code,
          0,
          `Rust service did not shut down cleanly\n${output}`,
        );
      } finally {
        clearTimeout(stop);
      }
    }
    await exited;
  }
}
