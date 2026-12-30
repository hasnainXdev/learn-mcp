import { forTenant, withClient } from "../src/db";
import { SET_TENANT_SQL } from "../src/tenant";
import { asOwner, asTableOwner, callerFor } from "./db-helpers";

// The data matrix (book lesson 19.12): act as one company against EVERY business
// table and try everything it must not be able to do. It lives here, apart from the
// tests, so the same matrix can be run against the real code (which must come back
// clean) and against code with a bug planted in it (which it must catch).
//
// The matrix is only as good as its ROUTES, the ways it reaches the data. A route
// is a small object, so a buggy route can stand in for a buggy query.

export const BUSINESS_TABLES = ["customers", "categories", "products", "orders", "order_items", "staging.flat_sales"] as const;
export type Table = (typeof BUSINESS_TABLES)[number];

// An existing row of one company, so a test can write a row that points at it.
export interface Fixture {
  categoryId: number;
  customerId: number;
  productId: number;
  orderId: number;
}

export async function fixtureOf(orgId: string): Promise<Fixture> {
  return asOwner(async (client) => {
    const { rows } = await client.query(
      `SELECT (SELECT min(category_id) FROM categories WHERE org_id = $1)::int AS "categoryId",
              (SELECT min(customer_id) FROM customers  WHERE org_id = $1)::int AS "customerId",
              (SELECT min(product_id)  FROM products   WHERE org_id = $1)::int AS "productId",
              (SELECT min(order_id)    FROM orders     WHERE org_id = $1)::int AS "orderId"`,
      [orgId],
    );
    return rows[0] as Fixture;
  });
}

export async function countsOf(orgId: string): Promise<Record<Table, number>> {
  return asOwner(async (client) => {
    const counts = {} as Record<Table, number>;
    for (const table of BUSINESS_TABLES) {
      counts[table] = (await client.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId])).rows[0].n;
    }
    return counts;
  });
}

// A statement that would add one valid row to `table` FOR `target`: nothing in it is
// wrong except whose row it is. Names and numbers cannot clash with existing rows, so
// when a write is refused it is refused for the company, not for another reason.
export function insertFor(table: Table, target: string, fixture: Fixture): { sql: string; params: unknown[] } {
  switch (table) {
    case "customers":
      return { sql: "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Planted Customer', 'planted@matrix.test', 'Nowhere')", params: [target] };
    case "categories":
      return { sql: "INSERT INTO categories (org_id, name) VALUES ($1, 'Planted Category')", params: [target] };
    case "products":
      return { sql: "INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, $2, 'Planted Product', 1.00)", params: [target, fixture.categoryId] };
    case "orders":
      return { sql: "INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, 990001, $2, DATE '2026-01-01')", params: [target, fixture.customerId] };
    case "order_items":
      return {
        sql: "INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, 99, $3, 1, 1.00)",
        params: [target, fixture.orderId, fixture.productId],
      };
    case "staging.flat_sales":
      return {
        sql: `INSERT INTO staging.flat_sales (org_id, order_id, line_no, order_date, customer_name, customer_email, customer_city, product_name, product_category, product_price, quantity)
              VALUES ($1, $2, 99, DATE '2026-01-01', 'x', 'x@matrix.test', 'x', 'x', 'x', 1.00, 1)`,
        params: [target, fixture.orderId],
      };
  }
}

// What a statement did, run inside a transaction that is ALWAYS rolled back, so a
// write that was wrongly accepted still leaves nothing behind.
export type Outcome = { rowCount: number } | { error: string };

// How the matrix reaches the data. Each route acts as ONE company.
export interface TableRoutes {
  // The org_id of every row the route can read from a table.
  read(as: string, table: Table): Promise<string[]>;
  // Runs one statement as that company.
  attempt(as: string, sql: string, params: unknown[]): Promise<Outcome>;
}

class RolledBack extends Error {
  constructor(readonly rowCount: number) {
    super("rolled back on purpose");
  }
}

// The REAL route: exactly what every tool does, through forTenant.
export const realRoutes: TableRoutes = {
  read: (as, table) => forTenant(callerFor(as), async (client) => (await client.query(`SELECT org_id FROM ${table}`)).rows.map((row) => row.org_id as string)),
  async attempt(as, sql, params) {
    try {
      await forTenant(
        callerFor(as),
        async (client) => {
          const result = await client.query(sql, params);
          throw new RolledBack(result.rowCount ?? 0);
        },
        { write: true },
      );
      return { error: "unreachable" };
    } catch (error) {
      if (error instanceof RolledBack) return { rowCount: error.rowCount };
      return { error: error instanceof Error ? error.message : String(error) };
    }
  },
};

// The table OWNER (stockroom_owner: not a superuser, no BYPASSRLS) with the company set the
// way the seed script sets it. FORCE row level security makes the same policies apply to it,
// including on staging.flat_sales, which the connector may only read.
export const ownerRoutes: TableRoutes = {
  read: (as, table) =>
    asTableOwner(async (client) => {
      await client.query("BEGIN");
      try {
        await client.query(SET_TENANT_SQL, [as]);
        return (await client.query(`SELECT org_id FROM ${table}`)).rows.map((row) => row.org_id as string);
      } finally {
        await client.query("ROLLBACK");
      }
    }),
  attempt: (as, sql, params) =>
    asTableOwner(async (client) => {
      await client.query("BEGIN");
      try {
        await client.query(SET_TENANT_SQL, [as]);
        const result = await client.query(sql, params);
        return { rowCount: result.rowCount ?? 0 } as Outcome;
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) } as Outcome;
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
      }
    }),
};

// BUG: a query that runs OUTSIDE forTenant, on a bare connection, so no company is
// ever set. (Somebody reaches for withClient because it is shorter.)
export const outsideForTenantRoutes: TableRoutes = {
  read: (_as, table) => withClient(async (client) => (await client.query(`SELECT org_id FROM ${table}`)).rows.map((row) => row.org_id as string)),
  async attempt(_as, sql, params) {
    return withClient(async (client) => {
      await client.query("BEGIN");
      try {
        const result = await client.query(sql, params);
        return { rowCount: result.rowCount ?? 0 };
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
      }
    });
  },
};

// BUG, the dangerous one (book lesson 19.9): the company was set for the whole
// SESSION (set_config(..., false)) by an earlier request, and this request, outside
// forTenant, runs on the same pooled connection and inherits it. `previousOf` says
// which company used the connection before the one acting now.
export function leakyPoolRoutes(previousOf: (as: string) => string): TableRoutes {
  const onLeakedConnection = async <T>(as: string, run: (client: import("pg").Client) => Promise<T>) =>
    withClient(async (client) => {
      await client.query("SELECT set_config('app.tenant_id', $1, false)", [previousOf(as)]);
      return run(client);
    });
  return {
    read: (as, table) => onLeakedConnection(as, async (client) => (await client.query(`SELECT org_id FROM ${table}`)).rows.map((row) => row.org_id as string)),
    attempt: (as, sql, params) =>
      onLeakedConnection(as, async (client) => {
        await client.query("BEGIN");
        try {
          const result = await client.query(sql, params);
          return { rowCount: result.rowCount ?? 0 } as Outcome;
        } catch (error) {
          return { error: error instanceof Error ? error.message : String(error) } as Outcome;
        } finally {
          await client.query("ROLLBACK").catch(() => undefined);
        }
      }),
  };
}

// The matrix. Returns every violation it found: an empty list means nothing leaked.
//
// Each company is both the actor and the victim, on every table:
//   READ    it sees exactly its own rows (a positive control, so "sees nothing"
//           cannot pass for "is protected"), and none of the other's.
//   WRITE   it can write its own row, and cannot write a row for the other company:
//           the database refuses with a row-level security error, not some other error.
//   CHANGE  it cannot update or delete the other company's rows.
//   MOVE    it cannot hand one of its own rows to the other company (WITH CHECK on UPDATE).
export async function runTableMatrix(
  routes: TableRoutes,
  companies: [string, string],
  fixtures: Record<string, Fixture>,
  expected: Record<string, Record<Table, number>>,
  // Tables the route has no right to write at all (the connector may only READ the
  // spreadsheet), so a refused write there is a missing privilege, not a policy.
  readOnlyTables: readonly Table[] = [],
): Promise<string[]> {
  const violations: string[] = [];
  const pairs: [string, string][] = [companies, [companies[1], companies[0]]];

  for (const [me, other] of pairs) {
    for (const table of BUSINESS_TABLES) {
      const ids = await routes.read(me, table);
      if (ids.length !== expected[me][table]) violations.push(`${me} sees ${ids.length} rows of ${table}, but its own data has ${expected[me][table]}`);
      const foreign = ids.filter((id) => id !== me).length;
      if (foreign > 0) violations.push(`${me} can read ${foreign} row(s) of ${other} in ${table}`);

      if (readOnlyTables.includes(table)) continue;

      const own = insertFor(table, me, fixtures[me]);
      const ownOutcome = await routes.attempt(me, own.sql, own.params);
      if ("error" in ownOutcome) violations.push(`${me} cannot write its own row into ${table}: ${ownOutcome.error}`);

      const cross = insertFor(table, other, fixtures[other]);
      const crossOutcome = await routes.attempt(me, cross.sql, cross.params);
      if ("rowCount" in crossOutcome) violations.push(`${me} wrote a row for ${other} into ${table}`);
      else if (!/row-level security/i.test(crossOutcome.error)) violations.push(`${me}'s write for ${other} into ${table} failed for another reason: ${crossOutcome.error}`);

      for (const sql of [`UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, `DELETE FROM ${table} WHERE org_id = $1`]) {
        const outcome = await routes.attempt(me, sql, [other]);
        // An error here (a foreign key, say) means nothing was changed. Only a changed row is a leak.
        if ("rowCount" in outcome && outcome.rowCount > 0) violations.push(`${me} changed ${outcome.rowCount} row(s) of ${other} in ${table}: ${sql.split(" ")[0]}`);
      }
    }

    // Moving one of its own rows to the other company. Only leaf tables, so nothing else points at the row.
    for (const [table, sql] of [
      ["order_items", "UPDATE order_items SET org_id = $2, line_no = 98 WHERE org_id = $1 AND order_id = $3 AND line_no = 1"],
      ["staging.flat_sales", "UPDATE staging.flat_sales SET org_id = $2, line_no = 98 WHERE org_id = $1 AND order_id = $3 AND line_no = 1"],
    ] as const) {
      if (readOnlyTables.includes(table)) continue;
      const outcome = await routes.attempt(me, sql, [me, other, fixtures[me].orderId]);
      if ("rowCount" in outcome && outcome.rowCount > 0) violations.push(`${me} moved a row of ${table} into ${other}`);
      else if ("error" in outcome && !/row-level security/i.test(outcome.error)) violations.push(`${me}'s move of a ${table} row failed for another reason: ${outcome.error}`);
    }
  }
  return violations;
}

// For the query checks: run a function with the company set the way the Worker sets it,
// and without it.
export async function asCompany<T>(orgId: string, run: (client: import("pg").Client) => Promise<T>): Promise<T> {
  return forTenant(callerFor(orgId), (client) => run(client));
}

// The same function on a connection that IGNORES row-level security (the test
// Postgres's superuser, like a role with BYPASSRLS), with no company set. Whatever
// it returns is what the SQL alone, without the database's help, lets through.
export async function bypassingRls<T>(run: (client: import("pg").Client) => Promise<T>): Promise<T> {
  return asOwner(async (client) => {
    await client.query("BEGIN READ ONLY");
    try {
      return await run(client);
    } finally {
      await client.query("ROLLBACK");
    }
  });
}
