import { createHash } from "node:crypto";
import type { Client } from "pg";

// The migration runner: the logic only, with no file access, so the command
// (scripts/migrate.ts) and the tests run exactly the same code.
//
// A migration is a numbered SQL file. The runner applies the ones a database
// has not seen yet, in order, and records each in a table called
// schema_migrations, so every database ends up with the same schema.
//
// Rules, each one enforced below:
// - A file is applied once. Its SHA-256 is recorded, and if an applied file is
//   edited later the run stops. Change a schema by adding a new file.
// - A file runs in one transaction with its record, so it is applied completely
//   or not at all. This means a file must not contain BEGIN or COMMIT itself.
// - Two runs at the same time take turns (an advisory lock), so a deploy and a
//   teammate can never apply the same file twice.
// - New files must be numbered higher than every applied file.

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export interface MigrationReport {
  applied: Migration[];
  alreadyApplied: number;
}

// "0003_normalize_orders.sql" becomes { version: 3, name: "normalize_orders" }.
export function parseMigration(fileName: string, sql: string): Migration {
  const match = /^(\d{4})_([a-z0-9_]+)\.sql$/.exec(fileName);
  if (!match) {
    throw new Error(
      `"${fileName}" is not a migration file name. Use four digits, an underscore, lowercase words and .sql, for example 0003_normalize_orders.sql.`,
    );
  }
  return { version: Number(match[1]), name: match[2], sql };
}

export function checksum(sql: string): string {
  return createHash("sha256").update(sql).digest("hex");
}

// Any number works as long as every run uses the same one.
const LOCK_KEY = 5_050_001;

export async function migrate(
  client: Client,
  migrations: Migration[],
  log: (line: string) => void = () => undefined,
): Promise<MigrationReport> {
  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].version === sorted[i - 1].version) {
      throw new Error(`Two migration files are numbered ${sorted[i].version}. Give each file its own number.`);
    }
  }

  // A session lock, so this needs a direct connection, not a pooled one.
  await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    integer     PRIMARY KEY,
        name       text        NOT NULL,
        checksum   text        NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);

    const recorded = await client.query<{ version: number; name: string; checksum: string }>(
      "SELECT version, name, checksum FROM schema_migrations ORDER BY version",
    );
    const done = new Map(recorded.rows.map((row) => [row.version, row]));
    const highestApplied = recorded.rows.at(-1)?.version ?? 0;

    // Check every file before running any of them, so a mistake in file 5
    // does not leave files 3 and 4 applied.
    const pending: Migration[] = [];
    for (const migration of sorted) {
      const row = done.get(migration.version);
      const label = `${String(migration.version).padStart(4, "0")}_${migration.name}.sql`;
      if (row) {
        if (row.checksum !== checksum(migration.sql)) {
          throw new Error(
            `${label} was changed after it was applied. Never edit an applied migration: restore the file and put the change in a new, higher-numbered one.`,
          );
        }
      } else if (migration.version < highestApplied) {
        throw new Error(
          `${label} is numbered lower than a migration that is already applied (${highestApplied}). Renumber it above ${highestApplied}.`,
        );
      } else {
        pending.push(migration);
      }
    }

    for (const migration of pending) {
      const label = `${String(migration.version).padStart(4, "0")}_${migration.name}.sql`;
      await client.query("BEGIN");
      try {
        await client.query(migration.sql);
        await client.query(
          "INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)",
          [migration.version, migration.name, checksum(migration.sql)],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`${label} failed and was rolled back: ${reason}`, { cause: error });
      }
      log(`applied ${label}`);
    }

    return { applied: pending, alreadyApplied: sorted.length - pending.length };
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => undefined);
  }
}
