import pg from "pg";
import { directConnectionUrl } from "./connection.ts";
import { seedCompany } from "./seed-lib.ts";

// Copies the demo company's sample sales into YOUR company, so the account you
// sign in with sees data in Claude and ChatGPT:
//
//   npm run db:seed:step -- <your company id>   (deployed server: the step-05 branch)
//   npm run db:seed -- <your company id>        (`npm run dev`: the dev branch)
//
// Your company id is the "id" of your company in the sign-in database. List the
// companies of the deployed server with:
//
//   npx wrangler d1 execute learn-mcp-step-05-auth --remote --command "SELECT id, name FROM organization"
//
// (use --local instead of --remote for the server running under `npm run dev`;
// its companies are not the same ones). It refuses a company that already has
// sales data, so running it twice never doubles anything.

const orgId = process.argv[2];
if (!orgId) {
  console.error("Usage: npm run db:seed -- <your company id>   (see the comment at the top of this file)");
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
  const report = await seedCompany(client, orgId);
  console.log(`Copied the demo sales into company ${orgId}:`, report);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => undefined);
}
