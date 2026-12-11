import { readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import pg from "pg";
import { directUrlFrom } from "./connection.ts";
import { dedicatedDatabases } from "./tenant-databases.ts";
import { companiesIn, companyFootprint } from "./where-lib.ts";

// Shows which database holds a company's rows, to confirm that a company's tool
// calls reached the database its tier says.
//
//   npm run tenant:where                     the companies each database has rows for
//   npm run tenant:where -- <company id>     what each database holds for that company
//
// It connects as the OWNER of each database (the strings in .env.step-07 and
// .env.<name> files), read-only, and prints host names, row counts and order
// numbers. Never a connection string.
//
// To prove a call went where it should, run it for the company, make the call in
// Claude or ChatGPT (for example create_order), and run it again: the count goes up
// in exactly one database.

const root = path.join(import.meta.dirname, "..");
const orgId = process.argv[2];
if (orgId && !/^[A-Za-z0-9_-]{1,64}$/.test(orgId)) {
  console.error("Usage: npm run tenant:where -- <company id>");
  process.exit(1);
}

interface Target {
  name: string;
  url: string | undefined;
}
const targets: Target[] = [{ name: "shared (HYPERDRIVE)", url: process.env.DATABASE_URL }];
for (const database of dedicatedDatabases(readFileSync(path.join(root, "wrangler.jsonc"), "utf8"))) {
  let url: string | undefined;
  try {
    url = parseEnv(readFileSync(path.join(root, database.envFile), "utf8")).DATABASE_URL;
  } catch {
    // reported below
  }
  targets.push({ name: `${database.binding}`, url });
}

for (const target of targets) {
  if (!target.url) {
    console.log(`\n${target.name}: no owner connection string found`);
    continue;
  }
  const url = directUrlFrom(target.url);
  const client = new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 15_000 });
  client.on("error", () => undefined);
  try {
    await client.connect();
    console.log(`\n${target.name}  (${url.hostname.split(".")[0]})`);
    if (!orgId) {
      const companies = await companiesIn(client);
      if (companies.length === 0) console.log("  no company has orders here");
      for (const c of companies) console.log(`  ${c.org_id.padEnd(34)} ${String(c.orders).padStart(5)} orders`);
    } else {
      const f = await companyFootprint(client, orgId);
      console.log(`  ${orgId}`);
      console.log(`  customers ${f.customers}, orders ${f.orders}, order lines ${f.orderItems}, latest order number ${f.latestOrderId ?? "none"}, settings row ${f.hasSettings ? "yes" : "no"}`);
      if (f.tenantRow) console.log(`  tenants row: ${f.tenantRow.tier}${f.tenantRow.database_binding ? ` -> ${f.tenantRow.database_binding}` : ""}`);
    }
  } catch (error) {
    console.log(`\n${target.name}: could not read (${error instanceof Error ? error.message : error})`);
    process.exitCode = 1;
  } finally {
    await client.end().catch(() => undefined);
  }
}
