import pg from "pg";
import { directConnectionUrl } from "./connection.ts";
import { SET_TENANT_SQL } from "../src/tenant.ts";

// Puts a company on a tier. Only the owner can do this (the Worker's login has no
// right to write the tenants table), so no tool and no stolen connector login can
// move a company.
//
//   npm run tenant:set -- <company id> shared
//   npm run tenant:set -- <company id> dedicated HYPERDRIVE_ENTERPRISE
//
// Run it against the SHARED database (DATABASE_URL in .env.step-07): the tenants
// table is read from there. For a dedicated company, first create its database and
// bind it (see TENANCY.md), and seed its data there with `npm run db:seed:enterprise`.
// The company set for the transaction is the company being changed, exactly as the
// Worker sets it, so row-level security is satisfied without any special right.

const [orgId, tier, binding] = process.argv.slice(2);
const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;
const BINDING = /^HYPERDRIVE_[A-Z0-9_]{1,40}$/;
const usage = "Usage: npm run tenant:set -- <company id> shared\n       npm run tenant:set -- <company id> dedicated HYPERDRIVE_<NAME>";

if (!orgId || !ORG_ID.test(orgId) || (tier !== "shared" && tier !== "dedicated")) {
  console.error(usage);
  process.exit(1);
}
if (tier === "dedicated" && (!binding || !BINDING.test(binding))) {
  console.error(usage);
  process.exit(1);
}
if (tier === "shared" && binding) {
  console.error("A shared company has no database binding.\n" + usage);
  process.exit(1);
}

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
  await client.query("BEGIN");
  await client.query(SET_TENANT_SQL, [orgId]);
  await client.query(
    `INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, $2, $3)
       ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier, database_binding = EXCLUDED.database_binding`,
    [orgId, tier, tier === "dedicated" ? binding : null],
  );
  await client.query("COMMIT");
  console.log(`Company ${orgId} is now ${tier}${tier === "dedicated" ? ` (${binding})` : ""}. It takes effect on its next request.`);
} catch (error) {
  await client.query("ROLLBACK").catch(() => undefined);
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => undefined);
}
