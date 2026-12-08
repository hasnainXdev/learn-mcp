import { describe, expect, it } from "vitest";
import { readOnly, withClient } from "../src/db";

// The staging.flat_sales spreadsheet from migration 0001, on a real Postgres.
// Every number below is a fact about the sample data, so a change to the file
// shows up here.

const query = async <T extends object>(sql: string): Promise<T[]> =>
  readOnly(async (client) => (await client.query<T>(sql)).rows);

describe("staging.flat_sales", () => {
  it("holds a year of order lines, one row per product on an order", async () => {
    const [facts] = await query<{ lines: number; orders: number; first: string; last: string; months: number }>(`
      SELECT count(*)::int AS lines, count(DISTINCT order_id)::int AS orders,
             min(order_date)::text AS first, max(order_date)::text AS last,
             count(DISTINCT date_trunc('month', order_date))::int AS months
      FROM staging.flat_sales`);
    expect(facts).toEqual({ lines: 239, orders: 120, first: "2025-12-08", last: "2026-11-24", months: 12 });
  });

  it("repeats the customer's details on every line of their orders", async () => {
    const [facts] = await query<{ lines: number; distinct_customers: number }>(`
      SELECT count(*)::int AS lines, count(DISTINCT customer_email)::int AS distinct_customers
      FROM staging.flat_sales`);
    // 12 customers, 239 copies of their name, email and city.
    expect(facts.distinct_customers).toBe(12);
    expect(facts.lines).toBeGreaterThan(facts.distinct_customers * 10);
  });

  it("has rows that put several products in one cell (breaks first normal form)", async () => {
    const rows = await query<{ product_name: string }>(
      "SELECT product_name FROM staging.flat_sales WHERE product_name LIKE '%,%' ORDER BY order_id",
    );
    expect(rows.map((r) => r.product_name)).toEqual([
      "Basmati Rice 5kg, Red Lentils 1kg",
      "Sugar 1kg, Black Tea 500g",
      "Shampoo 400ml, Toothpaste 150g",
      "Basmati Rice 5kg, Red Lentils 1kg",
      "Dish Soap 750ml, Laundry Powder 2kg",
    ]);
  });

  it("gives exactly one customer two cities, and one product two prices", async () => {
    const cities = await query<{ customer_name: string; cities: number }>(`
      SELECT customer_name, count(DISTINCT customer_city)::int AS cities
      FROM staging.flat_sales GROUP BY customer_name HAVING count(DISTINCT customer_city) > 1`);
    expect(cities).toEqual([{ customer_name: "Zainab Mart", cities: 2 }]);

    const prices = await query<{ product_name: string; prices: number }>(`
      SELECT product_name, count(DISTINCT product_price)::int AS prices
      FROM staging.flat_sales WHERE product_name NOT LIKE '%,%'
      GROUP BY product_name HAVING count(DISTINCT product_price) > 1`);
    expect(prices).toEqual([{ product_name: "Cooking Oil 1L", prices: 2 }]);
  });
});

// The three anomalies the flat design causes. Each one runs inside a
// transaction that is rolled back, so the table is the same afterwards.
describe("anomalies of the flat table", () => {
  async function rolledBack<T>(run: (c: import("pg").Client) => Promise<T>): Promise<T> {
    return withClient(async (client) => {
      await client.query("BEGIN");
      try {
        return await run(client);
      } finally {
        await client.query("ROLLBACK");
      }
    });
  }

  it("update anomaly: changing a city on one row leaves the customer with two cities", async () => {
    const cities = await rolledBack(async (client) => {
      await client.query(
        "UPDATE staging.flat_sales SET customer_city = 'Sukkur' WHERE order_id = (SELECT min(order_id) FROM staging.flat_sales WHERE customer_name = 'Asha Traders') AND line_no = 1",
      );
      const { rows } = await client.query(
        "SELECT DISTINCT customer_city FROM staging.flat_sales WHERE customer_name = 'Asha Traders' ORDER BY 1",
      );
      return rows.map((r) => r.customer_city);
    });
    expect(cities).toEqual(["Lahore", "Sukkur"]);
  });

  it("insert anomaly: a new product cannot be recorded until someone orders it", async () => {
    await expect(
      rolledBack((client) =>
        client.query(
          "INSERT INTO staging.flat_sales (product_name, product_category, product_price) VALUES ('Green Tea 250g', 'Beverages', 5.10)",
        ),
      ),
    ).rejects.toThrow(/null value in column "order_id"/);
  });

  it("delete anomaly: deleting an order also deletes the only record of a customer and a product", async () => {
    const after = await rolledBack(async (client) => {
      await client.query(
        "DELETE FROM staging.flat_sales WHERE order_id IN (SELECT order_id FROM staging.flat_sales WHERE product_name = 'Desk Lamp' OR customer_name = 'Hira Boutique')",
      );
      const { rows } = await client.query(
        "SELECT count(*) FILTER (WHERE customer_name = 'Hira Boutique')::int AS hira, count(*) FILTER (WHERE product_name = 'Desk Lamp')::int AS lamp FROM staging.flat_sales",
      );
      return rows[0];
    });
    expect(after).toEqual({ hira: 0, lamp: 0 });
  });
});
