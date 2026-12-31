import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { forTenant } from "../../src/db";
import { SET_TENANT_SQL, tenantKey } from "../../src/tenant";
import { asConnector, asOwner, callerFor } from "../db-helpers";
import { buildWorld, call, DEDICATED_NEIGHBOUR, ENTERPRISE, expectNoneOf, markersOf, SHARED_NEIGHBOUR } from "./world";

// Company A tries to reach company B's cache keys, and a query with its WHERE clause
// removed tries to read everyone's rows. Row-level security must still block it, in
// the shared database and in the dedicated one, and a company sent to the wrong
// database must see nothing.

const world = await buildWorld();
const { A, B, enterprise } = world;
const bravo = markersOf(world, "B");

type Run = <T>(f: (c: import("pg").Client) => Promise<T>) => Promise<T>;

describe("KV keys", () => {
  const settings = { currency: "JPY", fiscal_year_start_month: 4, sales_threshold: 777 };
  const keysOf = async (prefix: string) => (await env.SETTINGS_KV.list({ prefix })).keys.map((k) => k.name);

  it("each company's cache entry lives under its own key, and A's tools never read B's", async () => {
    await call(B.admin, "update_company_settings", settings);
    await call(B.admin, "get_company_settings");
    expect(await env.SETTINGS_KV.get(tenantKey(B, "settings"))).not.toBeNull();

    // A has set nothing, so it has no entry; B's entry is there to be stolen, and is not.
    expect(await env.SETTINGS_KV.get(tenantKey(A, "settings"))).toBeNull();
    for (let i = 0; i < 2; i++) {
      const reply = await call(A.admin, "get_company_settings");
      expect(reply.result?.structuredContent).toEqual({ configured: false });
      expectNoneOf(reply, ["jpy", "777", ...bravo], "A reading settings while B's are cached");
    }
    expect(await env.SETTINGS_KV.get(tenantKey(A, "settings"))).toBeNull();
  });

  it("A changing its settings clears A's entry and leaves B's alone", async () => {
    await call(B.admin, "get_company_settings");
    await call(A.admin, "update_company_settings", { currency: "USD", fiscal_year_start_month: 1, sales_threshold: 1 });
    await call(A.admin, "get_company_settings");
    expect(await env.SETTINGS_KV.get(tenantKey(A, "settings"))).not.toBeNull();
    await call(A.admin, "update_company_settings", { currency: "EUR" });
    expect(await env.SETTINGS_KV.get(tenantKey(A, "settings"))).toBeNull();
    expect(JSON.parse((await env.SETTINGS_KV.get(tenantKey(B, "settings"))) ?? "null")).toEqual(settings);
  });

  it("a poisoned entry under B's key cannot change what A sees, and A's cannot change B's", async () => {
    await env.SETTINGS_KV.put(tenantKey(B, "settings"), JSON.stringify({ currency: "XXX", fiscal_year_start_month: 9, sales_threshold: 1 }));
    const a = await call(A.admin, "get_company_settings");
    expect((a.result?.structuredContent as { settings: { currency: string } }).settings.currency).toBe("EUR");
    // B's poisoned entry is B's own problem and still B's own key: it expires, and a delete clears it.
    await env.SETTINGS_KV.delete(tenantKey(B, "settings"));
    expect(((await call(B.admin, "get_company_settings")).result?.structuredContent as { settings: { currency: string } }).settings.currency).toBe("JPY");
  });

  it("every key the server wrote starts with the company it belongs to", async () => {
    const all = (await env.SETTINGS_KV.list()).keys.map((k) => k.name);
    expect(all.length).toBeGreaterThan(0);
    for (const key of all) expect(key, key).toMatch(/^org:[A-Za-z0-9_-]+:settings$/);
    expect(await keysOf(`org:${A.orgId}:`)).not.toContain(tenantKey(B, "settings"));
  });

  it("a key cannot be built for another company out of A's context, or by smuggling the separator", () => {
    expect(tenantKey(A, "settings")).not.toBe(tenantKey(B, "settings"));
    expect(() => tenantKey(A, "settings", `org:${B.orgId}`)).toThrow();
    expect(() => tenantKey(A, `x:org:${B.orgId}:settings`)).toThrow();
    expect(() => tenantKey({ orgId: `${A.orgId}:org:${B.orgId}` }, "settings")).toThrow();
    // A company id that is the start of another's does not share its keys (the colon ends it).
    expect(tenantKey({ orgId: "co-1" }, "settings").startsWith(`org:${"co-10"}:`)).toBe(false);
  });
});

describe("a query with its WHERE clause removed, in each database", () => {
  const tables = ["customers", "categories", "products", "orders", "order_items", "staging.flat_sales", "company_settings", "tenants"];
  const world2 = {
    shared: { who: A.orgId, neighbour: SHARED_NEIGHBOUR, database: "HYPERDRIVE", owner: asOwner as Run, connector: asConnector as Run },
    dedicated: { who: B.orgId, neighbour: DEDICATED_NEIGHBOUR, database: ENTERPRISE, owner: enterprise.admin as Run, connector: enterprise.connector as Run },
  };

  for (const [tier, w] of Object.entries(world2)) {
    describe(`${tier} database`, () => {
      const asCompany = <T>(orgId: string, run: (c: import("pg").Client) => Promise<T>, write = false) =>
        forTenant(callerFor(orgId, "attacker", "admin", w.database), run, { write });

      it.each(tables)("SELECT * FROM %s, no WHERE, shows only the caller's own rows", async (table) => {
        const orgs = await asCompany(w.who, async (c) => (await c.query(`SELECT DISTINCT org_id FROM ${table}`)).rows.map((r) => r.org_id as string));
        expect(orgs.every((id) => id === w.who), `${table}: ${orgs.join(", ")}`).toBe(true);
      });

      it("has other companies' rows for it to see, so the test above is not empty", async () => {
        const everyone = await w.owner(async (c) => (await c.query("SELECT DISTINCT org_id FROM orders ORDER BY 1")).rows.map((r) => r.org_id as string));
        expect(everyone).toContain(w.neighbour);
        expect(everyone).toContain(w.who);
        expect((await asCompany(w.who, async (c) => (await c.query("SELECT count(*)::int AS n FROM orders")).rows[0].n)) as number).toBeGreaterThan(0);
      });

      it.each(tables)("sees nothing of %s when no company is set at all", async (table) => {
        const n = await w.connector(async (c) => (await c.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n as number);
        expect(n).toBe(0);
      });

      it("asking for the neighbour's rows by name, or for everyone but the caller, returns nothing", async () => {
        for (const sql of [
          `SELECT * FROM orders WHERE org_id = '${w.neighbour}'`,
          `SELECT * FROM order_items WHERE org_id <> '${w.who}'`,
          `SELECT * FROM orders o JOIN customers c ON c.customer_id = o.customer_id WHERE o.org_id <> '${w.who}'`,
        ]) {
          expect(await asCompany(w.who, async (c) => (await c.query(sql)).rowCount), sql).toBe(0);
        }
      });

      it("OR TRUE widens the filter to everything, and the database still returns only the caller's rows", async () => {
        const orgs = await asCompany(w.who, async (c) => (await c.query(`SELECT DISTINCT org_id FROM customers WHERE org_id = '${w.neighbour}' OR true`)).rows.map((r) => r.org_id as string));
        expect(orgs).toEqual([w.who]);
      });

      it("cannot write, change or delete the neighbour's rows", async () => {
        const before = await w.owner(async (c) => (await c.query("SELECT count(*)::int AS n FROM customers WHERE org_id = $1", [w.neighbour])).rows[0].n as number);
        await expect(
          asCompany(w.who, (c) => c.query("INSERT INTO categories (org_id, name) VALUES ($1, 'planted')", [w.neighbour]), true),
        ).rejects.toThrow(/row-level security/);
        const changed = await asCompany(w.who, async (c) => (await c.query("UPDATE customers SET name = 'hacked' WHERE org_id = $1", [w.neighbour])).rowCount, true);
        const removed = await asCompany(w.who, async (c) => (await c.query("DELETE FROM customers WHERE org_id <> $1", [w.who])).rowCount, true);
        expect([changed, removed]).toEqual([0, 0]);
        expect(await w.owner(async (c) => (await c.query("SELECT count(*)::int AS n FROM customers WHERE org_id = $1", [w.neighbour])).rows[0].n as number)).toBe(before);
        expect(await w.owner(async (c) => (await c.query("SELECT count(*)::int AS n FROM customers WHERE name = 'hacked'")).rows[0].n as number)).toBe(0);
      });

      it("cannot move a company to another tier or database", async () => {
        for (const sql of ["UPDATE tenants SET tier = 'shared'", "DELETE FROM tenants", "INSERT INTO tenants (org_id, tier) VALUES ('x', 'shared')"]) {
          await expect(asCompany(w.who, (c) => c.query(sql), true), sql).rejects.toThrow(/permission denied/);
        }
      });

      it("the company is set for the transaction only: on ONE connection, the next transaction starts with no company", async () => {
        // The setting is made with set_config(..., true). Made with false it would stay on the
        // connection, and the second transaction here would read the first company's rows.
        expect(SET_TENANT_SQL).toMatch(/set_config\('app\.tenant_id', \$1::text, true\)/);
        const rows = await w.connector(async (c) => {
          await c.query("BEGIN");
          await c.query(SET_TENANT_SQL, [w.who]);
          const during = (await c.query("SELECT count(*)::int AS n FROM orders")).rows[0].n as number;
          await c.query("COMMIT");
          await c.query("BEGIN");
          const after = (await c.query("SELECT count(*)::int AS n FROM orders")).rows[0].n as number;
          const setting = (await c.query("SELECT current_setting('app.tenant_id', true) AS v")).rows[0].v as string | null;
          await c.query("COMMIT");
          return { during, after, setting };
        });
        expect(rows.during).toBeGreaterThan(0);
        expect(rows.after).toBe(0);
        expect(rows.setting === null || rows.setting === "").toBe(true);
      });

      it("a pooled connection that served another company forgets it", async () => {
        const seen = [];
        for (const orgId of [w.who, w.neighbour, w.who]) {
          seen.push(await asCompany(orgId, async (c) => (await c.query("SELECT DISTINCT org_id FROM orders")).rows.map((r) => r.org_id as string)));
        }
        expect(seen.map((s) => s.join())).toEqual([w.who, w.neighbour, w.who]);
        expect(await w.connector(async (c) => (await c.query("SELECT count(*)::int AS n FROM orders")).rows[0].n as number)).toBe(0);
      });
    });
  }
});

describe("the tenants table", () => {
  it("shows A nothing of B's row, though B's row is in the same shared table", async () => {
    expect(await asOwner(async (c) => (await c.query("SELECT 1 FROM tenants WHERE org_id = $1", [B.orgId])).rowCount)).toBe(1);
    const aSees = await forTenant(callerFor(A.orgId, "u", "admin", "HYPERDRIVE"), async (c) => (await c.query("SELECT org_id FROM tenants")).rows);
    expect(aSees).toEqual([]);
    const bSees = await forTenant(callerFor(B.orgId, "u", "admin", "HYPERDRIVE"), async (c) => (await c.query("SELECT org_id, tier FROM tenants")).rows);
    expect(bSees).toEqual([{ org_id: B.orgId, tier: "dedicated" }]);
  });
});

describe("a company sent to the wrong database sees nothing, never someone else's rows", () => {
  const tables = ["customers", "orders", "order_items", "products", "categories"];

  it("A, read through B's dedicated database", async () => {
    for (const table of tables) {
      const n = await forTenant(callerFor(A.orgId, "u", "admin", ENTERPRISE), async (c) => (await c.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n as number);
      expect(n, table).toBe(0);
    }
  });

  it("B, read through the shared database where its rows are not", async () => {
    for (const table of tables) {
      const n = await forTenant(callerFor(B.orgId, "u", "admin", "HYPERDRIVE"), async (c) => (await c.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n as number);
      expect(n, table).toBe(0);
    }
  });

  it("no company's rows are in the other tier's database", async () => {
    const inShared = await asOwner(async (c) => (await c.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [B.orgId])).rows[0].n as number);
    const inDedicated = await enterprise.admin(async (c) => (await c.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [A.orgId])).rows[0].n as number);
    expect([inShared, inDedicated]).toEqual([0, 0]);
  });
});
