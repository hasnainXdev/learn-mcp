import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { DEMO_ORG_ID, seedCompany } from "../scripts/seed-lib.ts";
import { readOnly, withClient } from "../src/db";

// The keys and constraints of the sales schema (migration 0004), on a real
// Postgres. Each rejection test runs inside a transaction that is rolled back.

const TABLES = ["customers", "categories", "products", "orders", "order_items"];

async function rolledBack<T>(run: (client: Client) => Promise<T>): Promise<T> {
  return withClient(async (client) => {
    await client.query("BEGIN");
    try {
      return await run(client);
    } finally {
      await client.query("ROLLBACK");
    }
  });
}

describe("the company is in every key", () => {
  it("starts every primary key and every unique constraint with org_id", async () => {
    const keys = await readOnly(async (client) =>
      (await client.query<{ tbl: string; kind: string; def: string }>(`
        SELECT conrelid::regclass::text AS tbl, contype AS kind, pg_get_constraintdef(oid) AS def
        FROM pg_constraint
        WHERE contype IN ('p', 'u') AND conrelid::regclass::text = ANY($1)`, [TABLES])).rows,
    );
    // Five primary keys, plus unique constraints on customers, categories and products.
    expect(keys.filter((k) => k.kind === "p")).toHaveLength(5);
    expect(keys.filter((k) => k.kind === "u")).toHaveLength(3);
    for (const key of keys) expect(key.def).toMatch(/^(PRIMARY KEY|UNIQUE) \(org_id, /);
  });

  it("makes every foreign key carry org_id on both sides", async () => {
    const fks = await readOnly(async (client) =>
      (await client.query<{ def: string }>(`
        SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE contype = 'f' AND conrelid::regclass::text = ANY($1)`, [TABLES])).rows,
    );
    // products to categories, orders to customers, and order_items to orders and to products.
    expect(fks).toHaveLength(4);
    for (const { def } of fks) expect(def).toMatch(/^FOREIGN KEY \(org_id, .*\) REFERENCES \w+\(org_id, /);
  });

  it("refuses a row that points at another company's row", async () => {
    await withClient((client) => seedCompany(client, "company-a"));
    await withClient((client) => seedCompany(client, "company-b"));

    // Company B's order for company A's customer.
    await expect(
      rolledBack((c) =>
        c.query(`INSERT INTO orders (org_id, order_id, customer_id, order_date)
                 SELECT 'company-b', 99999, customer_id, current_date FROM customers WHERE org_id = 'company-a' LIMIT 1`),
      ),
    ).rejects.toThrow(/violates foreign key constraint "orders_org_id_customer_id_fkey"/);

    // Company B's order line for company A's product.
    await expect(
      rolledBack((c) =>
        c.query(`INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
                 SELECT 'company-b', 1001, 99, product_id, 1, 1 FROM products WHERE org_id = 'company-a' LIMIT 1`),
      ),
    ).rejects.toThrow(/violates foreign key constraint "order_items_org_id_product_id_fkey"/);

    // A line for an order number that company B does not have.
    await expect(
      rolledBack((c) =>
        c.query(`INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
                 SELECT 'company-b', 424242, 1, product_id, 1, 1 FROM products WHERE org_id = 'company-b' LIMIT 1`),
      ),
    ).rejects.toThrow(/violates foreign key constraint "order_items_org_id_order_id_fkey"/);
  });

  it("lets two companies use the same email and the same order number", async () => {
    const same = await readOnly(async (client) =>
      (await client.query(`
        SELECT (SELECT count(DISTINCT org_id) FROM customers WHERE email = 'asha@ashatraders.example')::int AS email_companies,
               (SELECT count(DISTINCT org_id) FROM orders WHERE order_id = 1001)::int AS order_companies`)).rows[0],
    );
    expect(same).toEqual({ email_companies: 3, order_companies: 3 });
  });
});

describe("constraints refuse bad rows", () => {
  const demo = DEMO_ORG_ID;
  const cases: [string, string, RegExp][] = [
    ["a negative price", `INSERT INTO products (org_id, category_id, name, list_price) SELECT org_id, category_id, 'Free money', -1 FROM categories WHERE org_id = '${demo}' LIMIT 1`, /products_list_price_check/],
    ["a zero quantity", `UPDATE order_items SET quantity = 0 WHERE org_id = '${demo}' AND order_id = 1001 AND line_no = 1`, /order_items_quantity_check/],
    ["a negative unit price", `UPDATE order_items SET unit_price = -5 WHERE org_id = '${demo}' AND order_id = 1001 AND line_no = 1`, /order_items_unit_price_check/],
    ["a second customer with the same email in one company", `INSERT INTO customers (org_id, name, email, city) VALUES ('${demo}', 'Twin', 'asha@ashatraders.example', 'Lahore')`, /customers_org_id_email_key/],
    ["a second product with the same name in one company", `INSERT INTO products (org_id, category_id, name, list_price) SELECT org_id, category_id, 'Sugar 1kg', 1 FROM categories WHERE org_id = '${demo}' LIMIT 1`, /products_org_id_name_key/],
    ["an email with no @", `INSERT INTO customers (org_id, name, email, city) VALUES ('${demo}', 'No Email', 'nobody', 'Lahore')`, /customers_email_check/],
    ["a blank name", `INSERT INTO customers (org_id, name, email, city) VALUES ('${demo}', '   ', 'blank@x.example', 'Lahore')`, /customers_name_check/],
    ["a company id with a space", `INSERT INTO categories (org_id, name) VALUES ('Acme Inc', 'Tools')`, /categories_org_id_check/],
    ["a missing company id", `INSERT INTO categories (name) VALUES ('Tools')`, /null value in column "org_id"/],
    ["deleting a customer who has orders", `DELETE FROM customers WHERE org_id = '${demo}' AND email = 'asha@ashatraders.example'`, /violates foreign key constraint/],
  ];

  it.each(cases)("refuses %s", async (_name, sql, message) => {
    await expect(rolledBack((c) => c.query(sql))).rejects.toThrow(message);
  });
});
