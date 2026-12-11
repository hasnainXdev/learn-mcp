import { readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { directUrlFrom } from "./connection.ts";
import { migrateAll, type MigrationTarget } from "./migrate-all-lib.ts";
import { readMigrations } from "./read-migrations.ts";
import { dedicatedDatabases } from "./tenant-databases.ts";

// Applies the numbered migrations to EVERY tenant database: the shared one and
// each dedicated one bound in wrangler.jsonc.
//
//   npm run db:migrate:all          apply them everywhere
//   npm run db:migrate:all -- --list  show the databases it would change, change nothing
//
// The shared database's owner string is DATABASE_URL (loaded from .env.step-07 by
// the npm script). Each dedicated database's owner string is in its own git-ignored
// file, .env.<name> (HYPERDRIVE_ENTERPRISE -> .env.enterprise), as DATABASE_URL.
// It prints the host and database of each target, never a connection string, and
// exits with an error if any database failed, after trying all of them.

const root = path.join(import.meta.dirname, "..");
const listOnly = process.argv.includes("--list");

function ownerUrl(raw: string | undefined): string | undefined {
  return raw ? directUrlFrom(raw).toString() : undefined;
}

const targets: MigrationTarget[] = [{ name: "shared (HYPERDRIVE)", url: ownerUrl(process.env.DATABASE_URL) }];
for (const database of dedicatedDatabases(readFileSync(path.join(root, "wrangler.jsonc"), "utf8"))) {
  let raw: string | undefined;
  try {
    raw = parseEnv(readFileSync(path.join(root, database.envFile), "utf8")).DATABASE_URL;
  } catch {
    // A missing file is reported below, with the other targets still tried.
  }
  targets.push({ name: `${database.binding} (${database.envFile})`, url: ownerUrl(raw) });
}

for (const target of targets) {
  const where = target.url ? `${new URL(target.url).hostname}${new URL(target.url).pathname}` : "no owner connection string";
  console.log(`Target ${target.name}: ${where}`);
}
if (listOnly) process.exit(0);

const results = await migrateAll(targets, readMigrations(), (line) => console.log(line));
for (const result of results) {
  console.log(
    result.ok
      ? `OK      ${result.name}: applied ${result.applied}, ${result.alreadyApplied} already applied.`
      : `FAILED  ${result.name}: ${result.error}`,
  );
}
if (results.some((result) => !result.ok)) {
  console.error("At least one database was not migrated. Fix it and run this again: databases already migrated are skipped.");
  process.exitCode = 1;
}
