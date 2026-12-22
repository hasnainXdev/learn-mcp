import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { directConnectionUrl } from "./connection.ts";
import { embedderFromEnv, embedProducts, loadPolicies, type PolicyFile } from "./embed-lib.ts";

// Loads a company's sales policies and product descriptions WITH their embeddings:
//
//   npm run embed:step -- <company id> <policy set>   (deployed server: the step-09 branch)
//   npm run embed -- <company id> <policy set>        (`npm run dev`: the dev branch)
//   npm run embed:enterprise -- <company id> <policy set>   (a dedicated company's own database)
//
// <policy set> is a folder under policies/: "standard" (a new customer may get up
// to 15% off) or "cautious" (up to 10%). Two companies with different rules show
// that each company's search answers from its own documents.
//
// It runs on your computer and calls Workers AI with an API token from the
// git-ignored file .env.workers-ai (CLOUDFLARE_ACCOUNT_ID and WORKERS_AI_API_TOKEN).
// Run it again after changing a policy: documents are replaced, not added twice.
// The company must already have its sample sales data (npm run db:seed:step), because
// product descriptions are copied with it.

const [orgId, setName] = process.argv.slice(2);
if (!orgId || !setName) {
  console.error("Usage: npm run embed:step -- <company id> <policy set: standard | cautious>");
  process.exit(1);
}
const dir = join(import.meta.dirname, "..", "policies", setName);
let files: PolicyFile[];
try {
  files = readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => ({ name, text: readFileSync(join(dir, name), "utf8") }));
} catch {
  console.error(`No policy set called "${setName}". Use a folder name under policies/ (standard or cautious).`);
  process.exit(1);
}

const url = directConnectionUrl();
console.log(`Target: ${url.hostname}${url.pathname}`);
const client = new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 15_000 });
client.on("error", (error) => console.error("connection error:", error.message));

try {
  const embedder = embedderFromEnv(process.env);
  await client.connect();
  const policies = await loadPolicies(client, orgId, files, embedder.embed);
  const products = await embedProducts(client, orgId, embedder.embed);
  console.log(`Embedded with the ${embedder.name} embedder for company ${orgId}: ${policies.documents} documents, ${policies.passages} passages, ${products} product descriptions.`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => undefined);
}
