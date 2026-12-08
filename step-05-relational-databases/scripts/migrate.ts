import pg from "pg";
import { directConnectionUrl } from "./connection.ts";
import { migrate } from "./migrate-lib.ts";
import { readMigrations } from "./read-migrations.ts";

// Applies the numbered SQL files in db/migrations/ to a Neon branch:
//
//   npm run db:migrate          the dev branch (DATABASE_URL in .dev.vars)
//   npm run db:migrate:step     the step-05 branch (DATABASE_URL in .env.step-05)
//
// It prints the host and database it is about to change, never the connection string.

let url: URL;
try {
  url = directConnectionUrl();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
console.log(`Target: ${url.hostname}${url.pathname}`);

const client = new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 15_000 });
client.on("error", (error) => console.error("connection error:", error.message));

try {
  await client.connect();
  const report = await migrate(client, readMigrations(), (line) => console.log(line));
  console.log(
    report.applied.length === 0
      ? `Nothing to apply (${report.alreadyApplied} already applied).`
      : `Applied ${report.applied.length}, ${report.alreadyApplied} already applied.`,
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => undefined);
}
