import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-lib.ts";
import { forTenant, lookupTenant } from "../src/db";
import { SET_TENANT_SQL } from "../src/tenant";
import { connectionStringFor } from "../src/tenant-router";
import { accessToken, createUser, type TestUser } from "./auth-helpers";
import { asConnector, asOwner, callerFor, dedicatedDatabase } from "./db-helpers";
import { callTool, rpc, type Send, type ToolReply } from "./helpers";

// The tenants table and the tenant router (TENANCY.md, build step 4): which
// database holds a company's data, and proof that tools reach the right one
// without knowing which it is.

const ENTERPRISE = "HYPERDRIVE_ENTERPRISE";
const enterprise = await dedicatedDatabase(ENTERPRISE);

// A row in the SHARED tenants table, written as the test Postgres's admin (the
// owner's job: the connector may not write this table).
const setTier = (orgId: string, tier: "shared" | "dedicated", binding: string | null = null) =>
  asOwner((client) =>
    client.query(
      `INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, $2, $3)
         ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier, database_binding = EXCLUDED.database_binding`,
      [orgId, tier, binding],
    ),
  );

function sendAs(who: TestUser): Send {
  return async (url, init) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${await accessToken(who)}`);
    return exports.default.fetch(url, { ...init, headers });
  };
}
const text = (reply: ToolReply) => reply.result?.content?.[0]?.text ?? "";
const structured = <T>(reply: ToolReply) => {
  expect(reply.result?.isError, text(reply)).not.toBe(true);
  return reply.result?.structuredContent as unknown as T;
};

describe("the tenants table", () => {
  const A = "tenants-a";
  const B = "tenants-b";
  beforeAll(async () => {
    await setTier(A, "dedicated", ENTERPRISE);
    await setTier(B, "shared");
  });

  // As the connector, in a transaction with the company set (or not set), rolled back.
  const asCompany = <T>(company: string | null, run: (client: import("pg").Client) => Promise<T>) =>
    asConnector(async (client) => {
      await client.query("BEGIN");
      try {
        if (company !== null) await client.query(SET_TENANT_SQL, [company]);
        return await run(client);
      } finally {
        await client.query("ROLLBACK");
      }
    });

  it("shows a company only its own row", async () => {
    const mine = await asCompany(A, async (c) => (await c.query("SELECT org_id, tier FROM tenants")).rows);
    expect(mine).toEqual([{ org_id: A, tier: "dedicated" }]);
    const theirs = await asCompany(B, async (c) => (await c.query("SELECT org_id FROM tenants")).rows);
    expect(theirs).toEqual([{ org_id: B }]);
  });

  it("shows nothing when no company is set (it fails closed)", async () => {
    expect(await asCompany(null, async (c) => (await c.query("SELECT 1 FROM tenants")).rowCount)).toBe(0);
  });

  it("cannot be changed by the connector: no tool can move a company to another tier", async () => {
    for (const sql of [
      "INSERT INTO tenants (org_id, tier) VALUES ('tenants-a', 'shared')",
      "UPDATE tenants SET tier = 'shared'",
      "DELETE FROM tenants",
    ]) {
      await expect(asCompany(A, (c) => c.query(sql)), sql).rejects.toThrow(/permission denied/);
    }
  });

  it("refuses a dedicated company with no database, a shared one with a database, and a bad name", async () => {
    await expect(setTier("bad-1", "dedicated", null)).rejects.toThrow(/tenants_tier_matches_binding/);
    await expect(setTier("bad-2", "shared", ENTERPRISE)).rejects.toThrow(/tenants_tier_matches_binding/);
    for (const binding of ["BETTER_AUTH_SECRET", "hyperdrive_enterprise", "HYPERDRIVE_", "HYPERDRIVE_X; DROP TABLE tenants"]) {
      await expect(setTier("bad-3", "dedicated", binding), binding).rejects.toThrow(/check constraint/);
    }
  });

  it("is forced for the owner too, and has one policy with both USING and WITH CHECK", async () => {
    const [table] = await asOwner(async (c) =>
      (await c.query("SELECT relrowsecurity AS on, relforcerowsecurity AS forced FROM pg_class WHERE relname = 'tenants'")).rows,
    );
    expect(table).toEqual({ on: true, forced: true });
    const policies = await asOwner(async (c) => (await c.query("SELECT qual, with_check FROM pg_policies WHERE tablename = 'tenants'")).rows);
    expect(policies).toHaveLength(1);
    expect(policies[0].qual).toContain("app.tenant_id");
    expect(policies[0].with_check).toContain("app.tenant_id");
  });
});

describe("lookupTenant: where a company's data lives", () => {
  it("puts a company with no row on the shared tier", async () => {
    expect(await lookupTenant("no-row-company")).toEqual({ tier: "shared", database: "HYPERDRIVE" });
  });

  it("follows a company's own row, and only its own", async () => {
    await setTier("lookup-a", "dedicated", ENTERPRISE);
    await setTier("lookup-b", "shared");
    expect(await lookupTenant("lookup-a")).toEqual({ tier: "dedicated", database: ENTERPRISE });
    expect(await lookupTenant("lookup-b")).toEqual({ tier: "shared", database: "HYPERDRIVE" });
    // Another company is not moved by lookup-a's row.
    expect(await lookupTenant("lookup-c")).toEqual({ tier: "shared", database: "HYPERDRIVE" });
  });

  it("fails, never falls back to shared, when the dedicated database is not bound here", async () => {
    await setTier("lookup-missing", "dedicated", "HYPERDRIVE_NOT_BOUND");
    await expect(lookupTenant("lookup-missing")).rejects.toThrow(/not configured/);
  });
});

describe("the router's choice of database", () => {
  it("returns the shared address for HYPERDRIVE and the dedicated one for its own binding", () => {
    expect(connectionStringFor("HYPERDRIVE")).toBe(env.HYPERDRIVE.connectionString);
    expect(connectionStringFor(ENTERPRISE)).toContain(enterprise.name);
    expect(connectionStringFor(ENTERPRISE)).not.toBe(connectionStringFor("HYPERDRIVE"));
  });

  it("refuses a name that is not a Hyperdrive binding, so a bad row cannot reach a secret", () => {
    for (const name of ["BETTER_AUTH_SECRET", "DB", "", "HYPERDRIVE-ENTERPRISE", "hyperdrive_enterprise", "HYPERDRIVE_a b"]) {
      expect(() => connectionStringFor(name), JSON.stringify(name)).toThrow(/not valid/);
    }
  });

  it("refuses a well-formed name this deployment has no binding for", () => {
    expect(() => connectionStringFor("HYPERDRIVE_NOT_BOUND")).toThrow(/not configured/);
  });
});

describe("forTenant reaches the database the identity names, and sets the company in it", () => {
  beforeAll(async () => {
    // Different data in each database for the same company id, so the answer shows where it came from.
    await asOwner((c) =>
      c.query("INSERT INTO categories (org_id, name) VALUES ('route-x', 'only in shared'), ('route-y', 'y in shared')"),
    );
    await enterprise.admin((c) =>
      c.query("INSERT INTO categories (org_id, name) VALUES ('route-x', 'only in enterprise'), ('route-y', 'y in enterprise')"),
    );
  });

  const names = (ctxDatabase: string, org: string) =>
    forTenant(callerFor(org, "u1", "member", ctxDatabase), async (client) =>
      (await client.query("SELECT name FROM categories ORDER BY name")).rows.map((r) => r.name as string),
    );

  it("reads the dedicated database for a company bound to it, and the shared one otherwise", async () => {
    expect(await names(ENTERPRISE, "route-x")).toEqual(["only in enterprise"]);
    expect(await names("HYPERDRIVE", "route-x")).toEqual(["only in shared"]);
  });

  it("sets the company in the dedicated database too: row-level security applies there", async () => {
    // No WHERE clause anywhere: only the company set for the transaction limits the rows.
    expect(await names(ENTERPRISE, "route-y")).toEqual(["y in enterprise"]);
    const setting = await forTenant(callerFor("route-x", "u1", "member", ENTERPRISE), async (c) =>
      (await c.query("SELECT current_setting('app.tenant_id', true) AS v")).rows[0].v as string,
    );
    expect(setting).toBe("route-x");
    // And it does not outlive the transaction on a pooled connection.
    const after = await enterprise.connector(async (c) => (await c.query("SELECT current_setting('app.tenant_id', true) AS v")).rows[0].v);
    expect(after === null || after === "").toBe(true);
  });

  it("refuses to run, and touches no database, for a binding that is not configured", async () => {
    await expect(names("HYPERDRIVE_NOT_BOUND", "route-x")).rejects.toThrow(/not configured/);
  });

  it("has the same migrations applied in both databases", async () => {
    const versions = (run: <T>(f: (c: import("pg").Client) => Promise<T>) => Promise<T>) =>
      run(async (c) => (await c.query("SELECT version, checksum FROM schema_migrations ORDER BY version")).rows);
    const shared = await versions(asOwner);
    expect(shared.length).toBeGreaterThanOrEqual(9);
    expect(await versions(enterprise.admin)).toEqual(shared);
  });
});

describe("tools through /mcp, for a shared company and a dedicated one", () => {
  let sharedCo: TestUser;
  let dedicatedCo: TestUser;
  const count = (table: string, orgId: string) => async (c: import("pg").Client) =>
    (await c.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId])).rows[0].n as number;

  beforeAll(async () => {
    sharedCo = await createUser();
    dedicatedCo = await createUser();
    await asOwner((c) => seedCompany(c, sharedCo.orgId));
    // The dedicated company's data lives only in its own database.
    await enterprise.admin((c) => seedCompany(c, dedicatedCo.orgId));
  });

  it("answers a company that has no tenants row from the shared database", async () => {
    const page = structured<{ count: number }>(await callTool("modern", "list_orders", { limit: 5 }, sendAs(sharedCo)));
    expect(page.count).toBe(5);
  });

  it("serves a dedicated company from its own database once the operator moves it", async () => {
    // Before the move the company is on the shared tier, where it has no data.
    const before = await callTool("modern", "list_orders", { limit: 5 }, sendAs(dedicatedCo));
    expect(text(before)).toMatch(/no sales data/i);

    await setTier(dedicatedCo.orgId, "dedicated", ENTERPRISE);
    // The very next request is routed to the dedicated database. No tool code changed.
    const after = structured<{ count: number; orders: { order_id: number }[] }>(
      await callTool("modern", "list_orders", { limit: 5 }, sendAs(dedicatedCo)),
    );
    expect(after.count).toBe(5);
    expect(await asOwner(count("orders", dedicatedCo.orgId))).toBe(0);
    expect(await enterprise.admin(count("orders", dedicatedCo.orgId))).toBe(120);
  });

  it("runs every kind of tool in the dedicated database: reads, summaries, schema and a write", async () => {
    await setTier(dedicatedCo.orgId, "dedicated", ENTERPRISE);
    const send = sendAs(dedicatedCo);
    expect(structured<{ total: { orders: number } }>(await callTool("modern", "get_sales_summary", { group_by: "month" }, send)).total.orders).toBe(120);
    expect(text(await callTool("modern", "describe_schema", {}, send))).toMatch(/orders/);
    expect(text(await callTool("modern", "compare_designs", {}, send))).not.toMatch(/unavailable/);

    // Ids are numbered across companies, so ask the dedicated database for this company's own.
    const [customerId, productId] = await enterprise.admin(async (c) => [
      (await c.query("SELECT min(customer_id)::int AS id FROM customers WHERE org_id = $1", [dedicatedCo.orgId])).rows[0].id as number,
      (await c.query("SELECT min(product_id)::int AS id FROM products WHERE org_id = $1", [dedicatedCo.orgId])).rows[0].id as number,
    ]);
    const created = await callTool("modern", "create_order", { customer_id: customerId, items: [{ product_id: productId, quantity: 2 }] }, send);
    expect(created.result?.isError, text(created)).not.toBe(true);
    // The write landed in the dedicated database only.
    expect(await enterprise.admin(count("orders", dedicatedCo.orgId))).toBe(121);
    expect(await asOwner(count("orders", dedicatedCo.orgId))).toBe(0);
    expect(await asOwner(count("orders", sharedCo.orgId))).toBe(120);
  });

  it("does not let a dedicated company's data reach a shared one, or the reverse", async () => {
    await setTier(dedicatedCo.orgId, "dedicated", ENTERPRISE);
    const shared = structured<{ orders: unknown[] }>(await callTool("modern", "list_orders", { limit: 50 }, sendAs(sharedCo)));
    const dedicated = structured<{ orders: unknown[] }>(await callTool("modern", "list_orders", { limit: 50 }, sendAs(dedicatedCo)));
    expect(shared.orders.length).toBe(50);
    expect(dedicated.orders.length).toBe(50);
    // The shared company has no rows in the dedicated database, and the reverse.
    expect(await enterprise.admin(count("orders", sharedCo.orgId))).toBe(0);
    expect(await asOwner(count("orders", dedicatedCo.orgId))).toBe(0);
  });

  it("fails closed, with the usual tool error, when a dedicated company's binding is missing", async () => {
    const orphan = await createUser();
    await setTier(orphan.orgId, "dedicated", "HYPERDRIVE_NOT_BOUND");
    const send = sendAs(orphan);
    // The server itself still works for them: only data access is refused.
    const listed = await rpc("modern", "tools/list", {}, undefined, send);
    expect(listed.error).toBeUndefined();
    for (const [name, args] of [["list_orders", {}], ["get_sales_summary", { group_by: "month" }], ["describe_schema", {}]] as const) {
      const reply = await callTool("modern", name, args, send);
      expect(reply.result?.isError, name).toBe(true);
      expect(text(reply)).toContain("temporarily unavailable");
      // Nothing about the setup leaks, and no data comes back from the shared database either.
      expect(text(reply)).not.toContain("HYPERDRIVE");
      expect(reply.result?.structuredContent).toBeUndefined();
    }
  });
});
