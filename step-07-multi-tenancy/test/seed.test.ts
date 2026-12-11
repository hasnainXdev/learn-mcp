import { describe, expect, it } from "vitest";
import { DEMO_ORG_ID, seedCompany } from "../scripts/seed-lib.ts";
import { asOwner, asTableOwner } from "./db-helpers";

// scripts/seed-company.ts copies the demo company into your own company.

const money = (org: string) =>
  asOwner(async (c) =>
    (await c.query("SELECT count(*)::int AS lines, sum(quantity * unit_price)::text AS revenue FROM order_items WHERE org_id = $1", [org])).rows[0],
  );

describe("seedCompany", () => {
  it("copies the demo company's whole sales history into another company", async () => {
    const report = await asTableOwner((c) => seedCompany(c, "my-company"));
    expect(report).toEqual({ categories: 5, customers: 12, products: 16, orders: 120, orderItems: 244, flatSales: 239 });

    expect(await money("my-company")).toEqual(await money(DEMO_ORG_ID));
  });

  it("gives the copy its own ids and points every row at the copy, not at the demo", async () => {
    const stray = await asOwner(async (c) =>
      (await c.query(`
        SELECT (SELECT count(*) FROM customers a JOIN customers b ON a.customer_id = b.customer_id AND a.org_id <> b.org_id)::int AS shared_customer_ids,
               (SELECT count(*) FROM orders o JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id WHERE o.org_id = 'my-company' AND c.org_id <> 'my-company')::int AS orders_of_other_company`)).rows[0],
    );
    expect(stray).toEqual({ shared_customer_ids: 0, orders_of_other_company: 0 });

    // Order numbers are kept: each company numbers its own orders.
    const numbers = await asOwner(async (c) => (await c.query("SELECT min(order_id) AS first, max(order_id) AS last FROM orders WHERE org_id = 'my-company'")).rows[0]);
    expect(numbers).toEqual({ first: 1001, last: 1120 });
  });

  it("refuses a company that already has sales data, and changes nothing", async () => {
    await expect(asTableOwner((c) => seedCompany(c, "my-company"))).rejects.toThrow(/already has sales data/);
    expect((await money("my-company")).lines).toBe(244);
  });

  it("refuses a company with only some data, instead of mixing the copy into it", async () => {
    await asOwner((c) => c.query("INSERT INTO categories (org_id, name) VALUES ('half-set-up', 'Own category')"));
    await expect(asTableOwner((c) => seedCompany(c, "half-set-up"))).rejects.toThrow(/already has sales data/);
    expect((await money("half-set-up")).lines).toBe(0);
  });

  it("refuses the demo company and ids that are not company ids", async () => {
    await expect(asTableOwner((c) => seedCompany(c, DEMO_ORG_ID))).rejects.toThrow(/demo company is the source/);
    await expect(asTableOwner((c) => seedCompany(c, "not a company"))).rejects.toThrow(/is not a company id/);
    await expect(asTableOwner((c) => seedCompany(c, "'; DROP TABLE orders; --"))).rejects.toThrow(/is not a company id/);
  });
});
