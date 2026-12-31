import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { CONNECTOR_ROLE, readRoleFacts, roleProblems } from "../scripts/role-checks";
import { SET_TENANT_SQL } from "../src/tenant";
import { asAdmin } from "./db-helpers";

// The two roles. The OWNER runs migrations and owns the tables (here the test
// Postgres's admin, on Neon neondb_owner). The CONNECTOR, stockroom_app, is the
// login the Worker uses through Hyperdrive. These tests check, against a real
// Postgres, that the connector can do its job and nothing more.

// A connection logged in as the connector, the same login the Worker has
// (test/use-test-database.ts points the Hyperdrive stand-in at it).
async function asConnector<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

// Runs one statement as the connector inside a transaction that is always rolled
// back, so a statement that wrongly succeeds still changes nothing.
async function attempt(sql: string): Promise<void> {
  await asConnector(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query(sql);
    } finally {
      await client.query("ROLLBACK");
    }
  });
}

// Every migration file as text. The tests run inside the Workers runtime, which has
// no access to the disk, so Vite reads the files when it builds the test.
const migrationFiles = import.meta.glob<string>("../db/migrations/*.sql", {
  query: "?raw",
  import: "default",
  eager: true,
});

// This test file's own copy of the database (see test/use-test-database.ts).
const thisDatabase = () => new URL(env.HYPERDRIVE.connectionString).pathname.slice(1);

const REFUSED = /permission denied|must be owner|must have CREATEROLE|permission to/i;

describe("the connector role is made safely", () => {
  it("does not bypass row-level security", async () => {
    const facts = await asAdmin((admin) => readRoleFacts(admin));
    // The check this step is built on: a role with BYPASSRLS skips every policy.
    expect(facts.exists).toBe(true);
    expect(facts.bypassRls).toBe(false);
  });

  it("has none of the powers that change the schema, other roles or the server", async () => {
    const facts = await asAdmin((admin) => readRoleFacts(admin));
    expect(facts).toMatchObject({
      canLogin: true,
      superuser: false,
      createRole: false,
      createDb: false,
      replication: false,
      memberOf: [],
      ownedObjects: 0,
    });
    expect(roleProblems(facts)).toEqual([]);
  });

  it("is judged by a check that can fail: a role made like the console makes them is caught", async () => {
    // A throwaway role, built the unsafe way, to prove the check above is not
    // passing just because it cannot see anything.
    const name = `unsafe_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    await asAdmin(async (admin) => {
      await admin.query(`CREATE ROLE ${name} LOGIN BYPASSRLS CREATEROLE`);
      try {
        await admin.query(`GRANT pg_read_all_data TO ${name}`);
        const problems = roleProblems(await readRoleFacts(admin, name));
        expect(problems.join(" | ")).toMatch(/BYPASSRLS/);
        expect(problems.join(" | ")).toMatch(/CREATEROLE/);
        expect(problems.join(" | ")).toMatch(/pg_read_all_data/);
      } finally {
        await admin.query(`DROP ROLE IF EXISTS ${name}`);
      }
    });
  });

  it("is reported missing, not safe, when the role does not exist", async () => {
    const facts = await asAdmin((admin) => readRoleFacts(admin, "no_such_role_here"));
    expect(roleProblems(facts)[0]).toMatch(/does not exist/);
  });

  it("is created by a migration that can run again, and that holds no password", async () => {
    const entries = Object.entries(migrationFiles);
    const connector = entries.find(([name]) => name.includes("/0007_"));
    expect(connector).toBeDefined();
    const sql = (connector as [string, string])[1];
    expect(sql).toMatch(/CREATE ROLE stockroom_app/);
    expect(sql).toMatch(/NOBYPASSRLS/);

    // A migration is committed to a public repo: no migration may carry a password.
    for (const [name, text] of entries) {
      const code = text.replace(/--.*$/gm, "");
      expect(code, `${name} must not set a password`).not.toMatch(/\bPASSWORD\b/i);
    }

    // Running it again, as the runner would after a failure, changes nothing.
    await asAdmin(async (admin) => {
      await admin.query("BEGIN");
      try {
        await admin.query(sql);
        expect(roleProblems(await readRoleFacts(admin))).toEqual([]);
      } finally {
        await admin.query("ROLLBACK");
      }
    }, thisDatabase());
  });
});

describe("what the connector may do", () => {
  it("logs in as stockroom_app", async () => {
    const user = await asConnector(async (client) => (await client.query("SELECT current_user AS u")).rows[0].u);
    expect(user).toBe(CONNECTOR_ROLE);
  });

  it("reads the business tables and the spreadsheet copy", async () => {
    await asConnector(async (client) => {
      for (const table of ["customers", "categories", "products", "orders", "order_items", "staging.flat_sales"]) {
        await client.query(`SELECT 1 FROM ${table} LIMIT 1`);
      }
    });
  });

  it("writes business rows: insert, update and delete", async () => {
    await asConnector(async (client) => {
      await client.query("BEGIN");
      try {
        // Row-level security (migration 0008) lets a transaction write only the
        // company it has set, exactly as the Worker sets it.
        await client.query(SET_TENANT_SQL, ["role-test"]);
        const inserted = await client.query(
          "INSERT INTO customers (org_id, name, email, city) VALUES ('role-test', 'Role Test', 'role@test.example', 'Lahore') RETURNING customer_id",
        );
        const id = inserted.rows[0].customer_id;
        const updated = await client.query("UPDATE customers SET city = 'Karachi' WHERE org_id = 'role-test' AND customer_id = $1", [id]);
        expect(updated.rowCount).toBe(1);
        const deleted = await client.query("DELETE FROM customers WHERE org_id = 'role-test' AND customer_id = $1", [id]);
        expect(deleted.rowCount).toBe(1);
      } finally {
        await client.query("ROLLBACK");
      }
    });
  });
});

describe("what the connector may not do", () => {
  const forbidden: Array<[string, string]> = [
    ["create a table in public", "CREATE TABLE public.evil (id int)"],
    ["create a table in staging", "CREATE TABLE staging.evil (id int)"],
    ["create a schema", "CREATE SCHEMA evil"],
    ["drop a table", "DROP TABLE orders"],
    ["alter a table", "ALTER TABLE customers ADD COLUMN evil int"],
    ["truncate a table (row-level security does not apply to TRUNCATE)", "TRUNCATE customers"],
    ["truncate every business table at once", "TRUNCATE customers, categories, products, orders, order_items CASCADE"],
    ["create an index", "CREATE INDEX evil_idx ON customers (name)"],
    ["create a function", "CREATE FUNCTION public.evil() RETURNS int LANGUAGE sql AS 'SELECT 1'"],
    ["create a role", "CREATE ROLE evil"],
    ["become the owner", "SET ROLE postgres"],
    ["turn off row-level security", "ALTER TABLE orders DISABLE ROW LEVEL SECURITY"],
    ["write the spreadsheet copy", "DELETE FROM staging.flat_sales"],
    ["read the migration bookkeeping", "SELECT * FROM schema_migrations"],
    ["read the sample data from before there were companies (1NF)", "SELECT * FROM staging.sales_1nf"],
    ["read the sample data from before there were companies (2NF orders)", "SELECT * FROM staging.orders_2nf"],
    ["read the sample data from before there were companies (2NF lines)", "SELECT * FROM staging.order_lines_2nf"],
  ];
  for (const [what, sql] of forbidden) {
    it(`cannot ${what}`, async () => {
      await expect(attempt(sql)).rejects.toThrow(REFUSED);
    });
  }

  it("holds exactly the table rights it was given, read from the catalog", async () => {
    // Not only "these statements fail": list every right on every table, so a
    // table added later with a wide grant, or a TRUNCATE right, is caught.
    const rights = await asAdmin(async (admin) => {
      const { rows } = await admin.query(
        `SELECT n.nspname || '.' || c.relname AS tbl,
                COALESCE(string_agg(p.priv, ',' ORDER BY p.priv)
                         FILTER (WHERE has_table_privilege($1, c.oid, p.priv)), '') AS granted
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'),
                              ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) AS p(priv)
          WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
          GROUP BY n.nspname, c.relname
          ORDER BY 1`,
        [CONNECTOR_ROLE],
      );
      return Object.fromEntries(rows.map((row) => [row.tbl, row.granted]));
    }, thisDatabase());

    const crud = "DELETE,INSERT,SELECT,UPDATE";
    expect(rights).toEqual({
      // The audit log is append only: the connector can add rows and read them, never change or delete one.
      "public.audit_log": "INSERT,SELECT",
      "public.categories": crud,
      "public.checkout_sessions": "INSERT,SELECT",
      "public.company_plans": "INSERT,SELECT,UPDATE",
      "public.processed_stripe_events": "INSERT,SELECT",
      // Settings are changed and read, never deleted, by the connector.
      "public.company_playbooks": "INSERT,SELECT,UPDATE",
      "public.draft_submissions": "INSERT,SELECT",
      "public.import_rows": "INSERT,SELECT",
      "public.imports": "INSERT,SELECT,UPDATE",
      "public.event_deliveries": "INSERT,SELECT,UPDATE",
      "public.event_outbox": "INSERT,SELECT",
      "public.event_subscriptions": "DELETE,INSERT,SELECT,UPDATE",
      "public.reports": "INSERT,SELECT,UPDATE",
      "public.company_settings": "INSERT,SELECT,UPDATE",
      "public.customers": crud,
      "public.order_items": crud,
      "public.orders": crud,
      "public.policy_documents": crud,
      "public.policy_passages": crud,
      "public.products": crud,
      "public.schema_migrations": "",
      // The connector may only READ the tenants table: only the owner moves a company.
      "public.tenants": "SELECT",
      "staging.flat_sales": "SELECT",
      "staging.order_lines_2nf": "",
      "staging.orders_2nf": "",
      "staging.sales_1nf": "",
    });
  });

  it("cannot create anything in any schema or in the database", async () => {
    const answers = await asAdmin(async (admin) => {
      const { rows } = await admin.query(
        `SELECT has_schema_privilege($1, 'public', 'CREATE')  AS public_create,
                has_schema_privilege($1, 'staging', 'CREATE') AS staging_create,
                has_schema_privilege($1, 'public', 'USAGE')   AS public_usage,
                has_schema_privilege($1, 'staging', 'USAGE')  AS staging_usage,
                has_database_privilege($1, current_database(), 'CREATE') AS database_create`,
        [CONNECTOR_ROLE],
      );
      return rows[0];
    }, thisDatabase());
    expect(answers).toEqual({
      public_create: false,
      staging_create: false,
      public_usage: true,
      staging_usage: true,
      database_create: false,
    });
  });
});
