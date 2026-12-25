import type { Client } from "pg";
import { SET_TENANT_SQL } from "../src/tenant.ts";

// What one database holds for one company, read as the owner for a check, never by the
// Worker. The logic only (no files, no environment), so the command and the tests
// run the same code.
//
// It sets the company for the transaction exactly as the Worker does, so it works
// whether or not the login skips row-level security.

export interface Footprint {
  customers: number;
  orders: number;
  orderItems: number;
  // The highest order number, or null when there are no orders.
  latestOrderId: number | null;
  hasSettings: boolean;
  // The row of the tenants table for this company (only the shared database has one).
  tenantRow: { tier: string; database_binding: string | null } | null;
}

export async function companyFootprint(client: Client, orgId: string): Promise<Footprint> {
  await client.query("BEGIN READ ONLY");
  try {
    await client.query(SET_TENANT_SQL, [orgId]);
    const one = async <T extends Record<string, unknown>>(sql: string) => (await client.query<T>(sql, [orgId])).rows[0];
    const counts = await one<{ customers: number; orders: number; items: number; latest: number | null }>(
      `SELECT (SELECT count(*)::int FROM customers WHERE org_id = $1) AS customers,
              (SELECT count(*)::int FROM orders WHERE org_id = $1) AS orders,
              (SELECT count(*)::int FROM order_items WHERE org_id = $1) AS items,
              (SELECT max(order_id)::int FROM orders WHERE org_id = $1) AS latest`,
    );
    const settings = await one<{ n: number }>("SELECT count(*)::int AS n FROM company_settings WHERE org_id = $1");
    const tenant = (await client.query<{ tier: string; database_binding: string | null }>("SELECT tier, database_binding FROM tenants WHERE org_id = $1", [orgId])).rows[0] ?? null;
    return {
      customers: counts.customers,
      orders: counts.orders,
      orderItems: counts.items,
      latestOrderId: counts.latest,
      hasSettings: settings.n > 0,
      tenantRow: tenant,
    };
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
  }
}

// Which companies a database has rows for, with their order counts. This reads across
// companies, so it only works with a login that skips row-level security (the Neon
// owner does; a test owner that does not sees nothing here).
export async function companiesIn(client: Client): Promise<{ org_id: string; orders: number }[]> {
  const { rows } = await client.query<{ org_id: string; orders: number }>(
    "SELECT org_id, count(*)::int AS orders FROM orders GROUP BY org_id ORDER BY org_id",
  );
  return rows;
}
