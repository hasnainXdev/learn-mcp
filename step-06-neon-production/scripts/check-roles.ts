import pg from "pg";
import { directConnectionUrl } from "./connection.ts";
import { CONNECTOR_ROLE, readRoleFacts, roleProblems } from "./role-checks.ts";
import { securityProblems } from "./security-checks.ts";

// Checks the connector role and the row-level security setup on a real Neon branch,
// with the same rules the tests enforce. Run it after the migration, and any time you suspect the role was
// changed in the console:
//
//   npm run db:check         the dev branch
//   npm run db:check:step    the step-06 branch
//
// It only reads. It prints the host and the facts, never a connection string.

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
  const facts = await readRoleFacts(client);
  console.log(`${CONNECTOR_ROLE}:`, facts);
  const problems = roleProblems(facts);
  if (problems.length > 0) {
    console.error(`NOT SAFE: ${problems.join("; ")}.`);
    process.exitCode = 1;
  } else {
    console.log(`OK: ${CONNECTOR_ROLE} cannot bypass row-level security or change the schema.`);
  }

  // The gaps row-level security leaves (book lesson 19.10): policies on every table,
  // no SECURITY DEFINER function, no unsafe view, no TRUNCATE right.
  const gaps = await securityProblems(client);
  if (gaps.length > 0) {
    console.error("NOT SAFE: the database has gaps in its row-level security:");
    for (const gap of gaps) console.error(`  - ${gap}`);
    process.exitCode = 1;
  } else {
    console.log("OK: every table the connector can use has forced row-level security and a policy, and no definer function, unsafe view or TRUNCATE right exists.");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => undefined);
}
