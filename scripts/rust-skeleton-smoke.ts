import assert from "node:assert/strict";
import { Database } from "./sqlite";
import { readFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildLegacyFixture } from "./rust-legacy-fixture";
import { withRustServer } from "./rust-test-server";

const contract = JSON.parse(
  await readFile(
    new URL(
      "../docs/rust-migration/fixtures/bun-contract.json",
      import.meta.url,
    ),
    "utf8",
  ),
);

async function startAndProbe(databasePath: string) {
  await withRustServer(
    databasePath,
    "yahoot-rust-smoke-local-only",
    async (base) => {
      for (const name of ["health", "config"]) {
        const response: Response = await fetch(`${base}/api/${name}`, {
          signal: AbortSignal.timeout(3000),
        });
        const body = await response.json();
        if (name === "health") {
          assert(
            Number.isInteger(body.uptimeSeconds) && body.uptimeSeconds >= 0,
          );
          body.uptimeSeconds = "<uptime_seconds>";
          for (const check of body.checks) {
            assert(Number.isInteger(check.ms) && check.ms >= 0);
            check.ms = "<duration_ms>";
          }
        }
        assert.deepEqual(
          {
            status: response.status,
            contentType: response.headers.get("content-type"),
            body,
          },
          contract.rest[name],
        );
      }
    },
  );
}

function snapshot(path: string, expectedJournalMode: "delete" | "wal") {
  const db = new Database(path, { create: false });
  try {
    assert.deepEqual(db.query("PRAGMA journal_mode").values(), [
      [expectedJournalMode],
    ]);
    assert.deepEqual(db.query("PRAGMA integrity_check").values(), [["ok"]]);
    assert.deepEqual(db.query("PRAGMA foreign_key_check").all(), []);
    return [
      db.query("SELECT * FROM _migrations ORDER BY name").all(),
      db.query("SELECT * FROM teachers ORDER BY id").all(),
      db.query("SELECT * FROM quizzes ORDER BY id").all(),
      db.query("SELECT * FROM questions ORDER BY id").all(),
      db.query("SELECT * FROM game_sessions ORDER BY id").all(),
      db.query("SELECT * FROM game_results ORDER BY id").all(),
    ] as const;
  } finally {
    db.close();
  }
}

const temp = await mkdtemp(join(tmpdir(), "yahoot-rust-skeleton-"));
try {
  const fresh = join(temp, "fresh/yahoot.db");
  await startAndProbe(fresh);
  const initial = snapshot(fresh, "wal");
  const migrations = await readdir(
    new URL("../apps/server-rust/migrations", import.meta.url),
  );
  assert.deepEqual(
    initial[0].map((row) => (row as { name: string }).name),
    migrations.filter((name) => name.endsWith(".sql")).sort(),
  );
  await startAndProbe(fresh);
  assert.deepEqual(snapshot(fresh, "wal"), initial);

  const { databasePath } = await buildLegacyFixture(join(temp, "legacy"));
  const legacy = snapshot(databasePath, "delete");
  await startAndProbe(databasePath);
  assert.deepEqual(snapshot(databasePath, "wal"), legacy);
  console.log(
    "Rust health, configuration, fresh setup, restart, and legacy startup verified.",
  );
} finally {
  await rm(temp, { force: true, recursive: true });
}
