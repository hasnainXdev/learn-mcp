import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-lib.ts";
import { SET_TENANT_SQL } from "../src/tenant";
import { asConnector, asOwner, asTableOwner } from "./db-helpers";
import { BUSINESS_TABLES, countsOf, fixtureOf, insertFor, type Fixture, type Table } from "./matrix-support";

// What the row-level security policies (migration 0008) do, table by table, for the
// two roles that matter: the connector the Worker uses, and the owner, which FORCE
// subjects to the same policies. The other company's data is real: both companies
// hold the full sample year.

// The connector may only READ staging.flat_sales (migration 0007), so its writes there are
// refused by privilege. The owner, which FORCE also binds, is used to test writes on all six.
const WRITABLE = BUSINESS_TABLES.filter((table) => table !== "staging.flat_sales");

const A = "rls-a";
const B = "rls-b";
let counts: Record<string, Record<Table, number>>;
let fixtures: Record<string, Fixture>;

beforeAll(async () => {
  await asTableOwner(async (client) => {
    await seedCompany(client, A);
    await seedCompany(client, B);
  });
  counts = { [A]: await countsOf(A), [B]: await countsOf(B) };
  fixtures = { [A]: await fixtureOf(A), [B]: await fixtureOf(B) };
});

// Runs `run` as the connector inside a transaction that is always rolled back,
// with the company set (or not set at all, when `company` is null).
function connectorAs<T>(company: string | null, run: (client: import("pg").Client) => Promise<T>): Promise<T> {
  return asConnector(async (client) => {
    await client.query("BEGIN");
    try {
      if (company !== null) await client.query(SET_TENANT_SQL, [company]);
      return await run(client);
    } finally {
      await client.query("ROLLBACK");
    }
  });
}

const countRows = async (client: import("pg").Client, table: string) => (await client.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n as number;

describe("the sample data is really there to be hidden", () => {
  it("holds a full year for both companies and for the demo company", async () => {
    for (const company of [A, B]) {
      expect(counts[company]).toEqual({ customers: 12, categories: 5, products: 16, orders: 120, order_items: 244, "staging.flat_sales": 239 });
    }
    // A superuser sees every company's rows at once: the three copies.
    const all = await asOwner(async (client) => countRows(client, "orders"));
    expect(all).toBe(360);
  });
});

describe("a query that sets no company sees nothing (fails closed)", () => {
  it.each(BUSINESS_TABLES)("the connector sees no rows of %s", async (table) => {
    expect(await connectorAs(null, (client) => countRows(client, table))).toBe(0);
  });

  it.each(BUSINESS_TABLES)("the table's owner, with no company set, sees no rows of %s either (FORCE)", async (table) => {
    // stockroom_owner owns the tables and is neither superuser nor BYPASSRLS.
    expect(await asTableOwner((client) => countRows(client, table))).toBe(0);
  });

  it("cannot write a row either", async () => {
    for (const table of BUSINESS_TABLES) {
      const { sql, params } = insertFor(table, A, fixtures[A]);
      // The spreadsheet is read-only for the connector: refused for the missing right before any policy.
      const refusal = table === "staging.flat_sales" ? /permission denied/ : /row-level security/;
      await expect(connectorAs(null, (client) => client.query(sql, params)), table).rejects.toThrow(refusal);
    }
  });

  it.each(BUSINESS_TABLES)("the owner with no company set cannot write a row of %s either", async (table) => {
    const { sql, params } = insertFor(table, A, fixtures[A]);
    await expect(
      asTableOwner(async (client) => {
        await client.query("BEGIN");
        try {
          await client.query(sql, params);
        } finally {
          await client.query("ROLLBACK");
        }
      }),
    ).rejects.toThrow(/row-level security/);
  });
});

describe("a query sees exactly the company that is set", () => {
  it.each(BUSINESS_TABLES)("%s: A sees A's rows and B sees B's, never mixed", async (table) => {
    for (const company of [A, B]) {
      const ids = await connectorAs(company, async (client) => (await client.query(`SELECT DISTINCT org_id FROM ${table}`)).rows.map((r) => r.org_id));
      expect(ids).toEqual([company]);
      expect(await connectorAs(company, (client) => countRows(client, table))).toBe(counts[company][table]);
    }
  });

  it.each(BUSINESS_TABLES)("%s: an owner that does not bypass the policies sees the same", async (table) => {
    const seen = await asTableOwner(async (client) => {
      await client.query("BEGIN");
      await client.query(SET_TENANT_SQL, [A]);
      try {
        return (await client.query(`SELECT DISTINCT org_id FROM ${table}`)).rows.map((r) => r.org_id);
      } finally {
        await client.query("ROLLBACK");
      }
    });
    expect(seen).toEqual([A]);
  });

  it("matches the company exactly: lookalike values see nothing", async () => {
    for (const odd of ["nobody", "", " ", "%", "rls-", "rls-a ", "RLS-A", "rls-a' OR '1'='1", "rls-a\u0000"]) {
      // A NUL character cannot be sent to Postgres at all; that is refused before any query.
      if (odd.includes("\u0000")) continue;
      expect(await connectorAs(odd, (client) => countRows(client, "orders")), JSON.stringify(odd)).toBe(0);
    }
  });

  it("does not let a statement choose a different company than the one set", async () => {
    // A is set; asking for B's rows by name still returns nothing.
    const seen = await connectorAs(A, async (client) => (await client.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [B])).rows[0].n);
    expect(seen).toBe(0);
    // Changing the setting in the middle of the transaction is the caller's own doing: it
    // is the same login, so this is not a leak, but it shows WHY the Worker is the only place
    // that sets it, from the verified token, and nothing a tool can influence.
    const switched = await connectorAs(A, async (client) => {
      await client.query(SET_TENANT_SQL, [B]);
      return countRows(client, "orders");
    });
    expect(switched).toBe(counts[B].orders);
  });
});

describe("WITH CHECK: a company cannot write a row for another company", () => {
  it.each(WRITABLE)("%s: refuses an insert for the other company, and accepts one for its own", async (table) => {
    const own = insertFor(table, A, fixtures[A]);
    await connectorAs(A, (client) => client.query(own.sql, own.params)); // accepted (rolled back afterwards)

    const foreign = insertFor(table, B, fixtures[B]);
    await expect(connectorAs(A, (client) => client.query(foreign.sql, foreign.params))).rejects.toThrow(/row-level security/);
  });

  it("refuses an update that would hand its own row to another company", async () => {
    await expect(
      connectorAs(A, (client) =>
        client.query("UPDATE order_items SET org_id = $1, line_no = 98 WHERE org_id = $2 AND order_id = $3 AND line_no = 1", [B, A, fixtures[A].orderId]),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("cannot update or delete another company's rows: they are not there to change", async () => {
    for (const table of WRITABLE) {
      const updated = await connectorAs(A, (client) => client.query(`UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [B]));
      expect(updated.rowCount, `update ${table}`).toBe(0);
    }
    const deleted = await connectorAs(A, (client) => client.query("DELETE FROM order_items WHERE org_id = $1", [B]));
    expect(deleted.rowCount).toBe(0);
    expect((await countsOf(B)).order_items).toBe(244);
  });

  it.each(BUSINESS_TABLES)("%s: an owner that does not bypass the policies is held to WITH CHECK too (FORCE)", async (table) => {
    const own = insertFor(table, A, fixtures[A]);
    const foreign = insertFor(table, B, fixtures[B]);
    const asA = (sql: string, params: unknown[]) =>
      asTableOwner(async (client) => {
        await client.query("BEGIN");
        await client.query(SET_TENANT_SQL, [A]);
        try {
          return await client.query(sql, params);
        } finally {
          await client.query("ROLLBACK");
        }
      });
    await asA(own.sql, own.params); // its own company: accepted
    await expect(asA(foreign.sql, foreign.params)).rejects.toThrow(/row-level security/);
  });
});

describe("the one exception is the one Postgres makes: a superuser", () => {
  it("sees every company, which is why the connector and the owner must not be one", async () => {
    // The test Postgres's built-in admin is a superuser. This is what a role with
    // BYPASSRLS would see too, and why the connector has neither (migration 0007).
    expect(await asOwner((client) => countRows(client, "orders"))).toBe(counts[A].orders * 3);
    const roles = await asOwner(async (client) =>
      (await client.query("SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname IN ('stockroom_app', 'stockroom_owner') ORDER BY 1")).rows,
    );
    expect(roles).toEqual([
      { rolname: "stockroom_app", rolsuper: false, rolbypassrls: false },
      { rolname: "stockroom_owner", rolsuper: false, rolbypassrls: false },
    ]);
  });
});

describe("TRUNCATE: row-level security does not apply to it, so nobody may do it", () => {
  const allTables = [...BUSINESS_TABLES, "staging.sales_1nf", "staging.orders_2nf", "staging.order_lines_2nf", "schema_migrations"];

  it.each(allTables)("the connector may not truncate %s", async (table) => {
    await expect(connectorAs(A, (client) => client.query(`TRUNCATE ${table}`))).rejects.toThrow(/permission denied/);
  });

  it.each(allTables)("the owner may not truncate %s", async (table) => {
    // Rolled back, so if the right were there the table would still not be emptied.
    await expect(
      asTableOwner(async (client) => {
        await client.query("BEGIN");
        try {
          await client.query(`TRUNCATE ${table} CASCADE`);
        } finally {
          await client.query("ROLLBACK");
        }
      }),
    ).rejects.toThrow(/permission denied/);
    expect(await asOwner((client) => countRows(client, "orders"))).toBe(counts[A].orders * 3);
  });

  it("is also withheld from every table the owner creates from now on", async () => {
    await asTableOwner((client) => client.query("CREATE TABLE made_later (id integer)"));
    const rights = await asOwner(async (client) =>
      (await client.query("SELECT has_table_privilege('stockroom_owner', 'made_later', 'TRUNCATE') AS truncate, has_table_privilege('stockroom_owner', 'made_later', 'INSERT') AS insert")).rows[0],
    );
    expect(rights).toEqual({ truncate: false, insert: true });
    await asTableOwner((client) => client.query("DROP TABLE made_later"));
  });
});

describe("the policy itself, read from the catalog", () => {
  it("is one policy per table, for all roles and all commands, with both USING and WITH CHECK", async () => {
    const policies = await asOwner(async (client) =>
      (
        await client.query(
          `SELECT n.nspname || '.' || c.relname AS tbl, p.polname, p.polcmd, p.polroles::text AS roles,
                  pg_get_expr(p.polqual, p.polrelid) AS using_expr, pg_get_expr(p.polwithcheck, p.polrelid) AS check_expr,
                  c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
             FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace
            ORDER BY 1`,
        )
      ).rows,
    );
    expect(policies.map((p) => p.tbl)).toEqual(["public.audit_log", "public.categories", "public.checkout_sessions", "public.checkout_sessions", "public.company_plans", "public.company_plans", "public.company_playbooks", "public.company_settings", "public.customers", "public.draft_submissions", "public.event_deliveries", "public.event_outbox", "public.event_subscriptions", "public.import_rows", "public.imports", "public.order_items", "public.orders", "public.policy_documents", "public.policy_passages", "public.processed_stripe_events", "public.products", "public.reports", "public.tenants", "staging.flat_sales"]);
    // Step 20's webhook lookup: two SELECT-only policies for the table owner, never the connector.
    const lookups = policies.filter((p) => p.polname === "billing_lookup");
    expect(lookups.map((p) => p.tbl)).toEqual(["public.checkout_sessions", "public.company_plans"]);
    for (const policy of lookups) {
      expect(policy.polcmd).toBe("r");
      expect(policy.roles).not.toBe("{0}");
      expect(policy.using_expr).toContain("app.billing_reference");
    }
    for (const policy of policies.filter((p) => p.polname !== "billing_lookup")) {
      expect(policy.polname).toBe("tenant_isolation");
      expect(policy.polcmd).toBe("*");
      expect(policy.roles).toBe("{0}"); // PUBLIC: the owner is covered, not only the connector
      expect(policy.enabled).toBe(true);
      expect(policy.forced).toBe(true);
      expect(policy.using_expr).toBe("(org_id = current_setting('app.tenant_id'::text, true))");
      expect(policy.check_expr).toBe(policy.using_expr);
    }
  });
});

describe("through the exact login the Worker uses", () => {
  it("is the connector, not a superuser, and row-level security is active for it", async () => {
    const who = await asConnector(async (client) => (await client.query("SELECT current_user AS u, current_setting('is_superuser') AS su, row_security_active('orders') AS rls_on")).rows[0]);
    expect(who).toEqual({ u: "stockroom_app", su: "off", rls_on: true });
  });
});
