import { Database } from "./sqlite";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const fixturePassword = "yahoot-fixture-password";
export const fixtureShareToken = "legacy-fixture-share";
export const fixtureGif = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64",
);

export async function buildLegacyFixture(directory: string) {
  const migrations = new URL(
    "../apps/server-rust/migrations/",
    import.meta.url,
  );
  const seed = await readFile(
    new URL("../docs/rust-migration/fixtures/legacy.sql", import.meta.url),
    "utf8",
  );
  const passwordHash =
    "$argon2id$v=19$m=65536,t=2,p=1$9sYGBwkav6PNijUEtYXemneL1DDz24MiteHeKVFwGS8$Otu1NduzQ4ooPCtixe+Q5lU7LAQlN1+bpdfnfZLTpSU";
  const files = await Promise.all(
    ["001_init.sql", "002_public_results.sql"].map(async (name) => ({
      name,
      sql: await readFile(new URL(name, migrations), "utf8"),
    })),
  );

  await mkdir(directory);
  const databasePath = resolve(directory, "legacy.db");
  const db = new Database(databasePath, { create: true });
  try {
    db.exec("pragma foreign_keys = on");
    db.exec(
      "create table _migrations (name text primary key, applied_at text not null)",
    );
    const insertMigration = db.prepare("insert into _migrations values (?, ?)");
    db.transaction(() => {
      for (const [index, { name, sql }] of files.entries()) {
        db.exec(sql);
        insertMigration.run(name, "2024-01-01T00:00:00.000Z");
        if (index === 0) {
          db.exec(seed);
          db.run("update teachers set password_hash = ?", [passwordHash]);
        }
      }
      db.run("update game_sessions set share_token = ?", [fixtureShareToken]);
    });
  } finally {
    db.close();
  }
  const uploads = resolve(directory, "uploads");
  await mkdir(uploads);
  await writeFile(resolve(uploads, "fixture.gif"), fixtureGif);
  return { databasePath, uploads };
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const directory = process.argv[2];
  if (!directory)
    throw new Error(
      "Usage: pnpm exec tsx scripts/rust-legacy-fixture.ts <new-directory>",
    );
  const { databasePath } = await buildLegacyFixture(resolve(directory));
  console.log(databasePath);
}
