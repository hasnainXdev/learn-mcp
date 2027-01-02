import pg from "pg";
import { directConnectionUrl } from "./connection.ts";
import { DEMO_ORG_A, DEMO_ORG_B, seedSql } from "./seed-lib.ts";

const companies = [
  { orgId: DEMO_ORG_A, slug: "acme-parts", name: "Acme Parts Co" },
  { orgId: DEMO_ORG_B, slug: "beacon-supply", name: "Beacon Supply Co" },
] as const;

let url: URL;
try { url = directConnectionUrl(); } catch (error) { console.error(error instanceof Error ? error.message : error); process.exit(1); }
console.log(`Target: ${url.hostname}${url.pathname}`);
const client = new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 15_000 });
client.on("error", (error) => console.error("connection error:", error.message));
try {
  await client.connect();
  await client.query("BEGIN");
  await client.query(seedSql(companies[0], 0));
  await client.query(seedSql(companies[1], 100));
  await client.query("COMMIT");
  console.log(`Seeded ${companies.length} demo companies.`);
} catch (error) {
  await client.query("ROLLBACK").catch(() => undefined);
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => undefined);
}
