import pg from "pg";
import { migrate, type Migration } from "./migrate-lib.ts";

// Runs the numbered migrations on every tenant database, one after another, and
// reports each one separately. The logic only (no file or environment access), so
// the command and the tests run the same code.
//
// One database failing does NOT stop the others: a dedicated database that is
// unreachable, or one with a migration that cannot apply, must not leave every
// other company behind. The caller gets one result per database and decides what
// a failure means (the command exits with an error).
//
// Migrations are rolled out additively (new tables and columns first, code after),
// so while some databases are migrated and others are not yet, the Worker running
// in between works against both.

export interface MigrationTarget {
  // A label for the report: "shared", or the dedicated binding name.
  name: string;
  // The direct OWNER connection string, or undefined when it was not found.
  url: string | undefined;
}

export interface TargetResult {
  name: string;
  ok: boolean;
  applied: number;
  alreadyApplied: number;
  // Why it failed. Never contains a connection string.
  error?: string;
}

export async function migrateAll(
  targets: MigrationTarget[],
  migrations: Migration[],
  log: (line: string) => void = () => undefined,
): Promise<TargetResult[]> {
  const results: TargetResult[] = [];
  for (const target of targets) {
    if (!target.url) {
      results.push({ name: target.name, ok: false, applied: 0, alreadyApplied: 0, error: "no owner connection string was found for it" });
      continue;
    }
    const client = new pg.Client({ connectionString: target.url, connectionTimeoutMillis: 15_000 });
    client.on("error", () => undefined);
    try {
      await client.connect();
      const report = await migrate(client, migrations, (line) => log(`[${target.name}] ${line}`));
      results.push({ name: target.name, ok: true, applied: report.applied.length, alreadyApplied: report.alreadyApplied });
    } catch (error) {
      // Only the message: a connection error's message does not hold the address or password.
      results.push({ name: target.name, ok: false, applied: 0, alreadyApplied: 0, error: error instanceof Error ? error.message : String(error) });
    } finally {
      await client.end().catch(() => undefined);
    }
  }
  return results;
}
