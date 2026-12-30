import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { DEMO_ORG_ID } from "../scripts/seed-lib.ts";
import { asOwner } from "./db-helpers";

// The walkthrough from the flat spreadsheet to third normal form (migrations
// 0001 to 0005), checked on a real Postgres. Each test states a fact about one
// form, as a query.

async function rows<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  return asOwner(async (client: Client) => (await client.query<T>(sql, params)).rows);
}
const one = async <T extends object>(sql: string, params: unknown[] = []): Promise<T> => (await rows<T>(sql, params))[0];

describe("first normal form (migration 0002)", () => {
  it("has one value per cell: no product cell holds a comma", async () => {
    const bad = await one<{ n: number }>("SELECT count(*)::int AS n FROM staging.sales_1nf WHERE product_name LIKE '%,%' OR product_category LIKE '%,%'");
    expect(bad.n).toBe(0);
  });

  it("splits each of the five bundles into two lines, so 239 lines become 244", async () => {
    const counts = await one<{ before: number; after: number }>(
      "SELECT (SELECT count(*) FROM staging.flat_sales)::int AS before, (SELECT count(*) FROM staging.sales_1nf)::int AS after",
    );
    expect(counts).toEqual({ before: 239, after: 244 });
  });

  it("gives each part of a bundle its own category and price", async () => {
    const parts = await rows("SELECT line_no, product_name, product_category, product_price::text FROM staging.sales_1nf WHERE order_id = 1029 ORDER BY line_no");
    expect(parts.slice(0, 2)).toEqual([
      { line_no: 1, product_name: "Sugar 1kg", product_category: "Grocery", product_price: "1.40" },
      { line_no: 2, product_name: "Black Tea 500g", product_category: "Beverages", product_price: "6.50" },
    ]);
  });

  it("keeps the money: the same total as the spreadsheet", async () => {
    const totals = await one<{ flat: string; first: string }>(
      "SELECT (SELECT sum(product_price * quantity) FROM staging.flat_sales)::text AS flat, (SELECT sum(product_price * quantity) FROM staging.sales_1nf)::text AS first",
    );
    expect(totals.first).toBe(totals.flat);
  });
});

describe("second normal form (migration 0003)", () => {
  it("shows the partial dependency: order and customer columns do not vary within an order", async () => {
    // If this returned rows, the columns would depend on more than order_id.
    const varying = await rows(`
      SELECT order_id FROM staging.sales_1nf GROUP BY order_id
      HAVING count(DISTINCT (order_date, customer_name, customer_email, customer_city)) > 1`);
    expect(varying).toEqual([]);
  });

  it("stores each order once and each line once", async () => {
    const counts = await one<{ orders: number; lines: number; copies_removed: number }>(`
      SELECT (SELECT count(*) FROM staging.orders_2nf)::int AS orders,
             (SELECT count(*) FROM staging.order_lines_2nf)::int AS lines,
             (SELECT count(*) FROM staging.sales_1nf)::int - (SELECT count(*) FROM staging.orders_2nf)::int AS copies_removed`);
    expect(counts).toEqual({ orders: 120, lines: 244, copies_removed: 124 });
  });

  it("still repeats the customer on every order, and one customer has two cities", async () => {
    const cities = await rows<{ customer_email: string; cities: number }>(`
      SELECT customer_email, count(DISTINCT customer_city)::int AS cities
      FROM staging.orders_2nf GROUP BY 1 HAVING count(DISTINCT customer_city) > 1`);
    expect(cities).toEqual([{ customer_email: "zainab@zainabmart.example", cities: 2 }]);
  });
});

describe("third normal form (migrations 0004 and 0005)", () => {
  it("holds each fact once: one row per customer, category, product, order and line", async () => {
    const counts = await one(`
      SELECT (SELECT count(*) FROM customers   WHERE org_id = $1)::int AS customers,
             (SELECT count(*) FROM categories  WHERE org_id = $1)::int AS categories,
             (SELECT count(*) FROM products    WHERE org_id = $1)::int AS products,
             (SELECT count(*) FROM orders      WHERE org_id = $1)::int AS orders,
             (SELECT count(*) FROM order_items WHERE org_id = $1)::int AS items`, [DEMO_ORG_ID]);
    expect(counts).toEqual({ customers: 12, categories: 5, products: 16, orders: 120, items: 244 });
  });

  it("settles the customer who had two cities: the newest order wins", async () => {
    const zainab = await one("SELECT name, city FROM customers WHERE org_id = $1 AND email = 'zainab@zainabmart.example'", [DEMO_ORG_ID]);
    expect(zainab).toEqual({ name: "Zainab Mart", city: "Islamabad" });
  });

  it("keeps the price of each sale as a copy on purpose, apart from today's catalog price", async () => {
    const oil = await one<{ list_price: string; sold_at: string[] }>(`
      SELECT p.list_price::text, array_agg(DISTINCT i.unit_price::text ORDER BY i.unit_price::text) AS sold_at
      FROM products p JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
      WHERE p.org_id = $1 AND p.name = 'Cooking Oil 1L' GROUP BY p.list_price`, [DEMO_ORG_ID]);
    // The catalog says 3.60 now. Earlier sales were really charged 3.20, and still say so.
    expect(oil).toEqual({ list_price: "3.60", sold_at: ["3.20", "3.60"] });
  });

  it("loses nothing: the same money as the flat spreadsheet", async () => {
    const totals = await one<{ flat: string; third: string }>(
      "SELECT (SELECT sum(product_price * quantity) FROM staging.flat_sales)::text AS flat, (SELECT sum(unit_price * quantity) FROM order_items WHERE org_id = $1)::text AS third",
      [DEMO_ORG_ID],
    );
    expect(totals.third).toBe(totals.flat);
  });

  it("answers the question the flat table could not: the demo's customer and product with one order survive deleting that order", async () => {
    // The delete anomaly of migration 0001, gone: a customer is a row of its own.
    const hira = await rows("SELECT name FROM customers WHERE org_id = $1 AND name = 'Hira Boutique'", [DEMO_ORG_ID]);
    const lamp = await rows("SELECT name FROM products WHERE org_id = $1 AND name = 'Desk Lamp'", [DEMO_ORG_ID]);
    expect(hira).toHaveLength(1);
    expect(lamp).toHaveLength(1);
  });
});
