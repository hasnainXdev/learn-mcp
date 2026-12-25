import type { Client } from "pg";
import { SET_TENANT_SQL } from "../src/tenant.ts";

// Copies the demo company's sales into another company, so a signed-in account
// sees data. The logic only (no file or network access), so the command and the
// tests run the same code.
//
// It copies by NAME, not by number: a company's customers, categories and
// products get new ids of their own, and the copied orders and lines are pointed
// at the new ids. Order numbers are kept (each company numbers its own orders).
//
// ROW-LEVEL SECURITY. Every business table is forced to show a transaction only
// the company it has set (migration 0008), and that includes the role running this
// script when it is not a superuser or BYPASSRLS role. So this script sets the
// company exactly as the Worker does: first the demo company, to READ the source
// rows, then the new company, to WRITE the copies. One statement can only see one
// company, so the demo's rows are read into memory first (a few hundred rows),
// then written under the new company.

export const DEMO_ORG_ID = "demo-stockroom";
// The same shape the database accepts for org_id (see migration 0004).
const ORG_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export interface SeedReport {
  categories: number;
  customers: number;
  products: number;
  orders: number;
  orderItems: number;
  // The company's copy of the flat spreadsheet, for compare_designs.
  flatSales: number;
}

// Rows read from the demo company, as plain JSON.
async function readJson(client: Client, sql: string): Promise<unknown[]> {
  const { rows } = await client.query(sql, [DEMO_ORG_ID]);
  return rows[0].rows as unknown[];
}

const setTenant = (client: Client, orgId: string) => client.query(SET_TENANT_SQL, [orgId]);

export async function seedCompany(client: Client, orgId: string): Promise<SeedReport> {
  if (!ORG_ID_PATTERN.test(orgId)) {
    throw new Error(`"${orgId}" is not a company id. It has 1 to 64 letters, digits, "-" or "_".`);
  }
  if (orgId === DEMO_ORG_ID) throw new Error("The demo company is the source. Give your own company's id.");

  await client.query("BEGIN");
  try {
    // --- 1. As the demo company: read the source rows. ---
    await setTenant(client, DEMO_ORG_ID);
    const demoTotals = (
      await client.query(
        "SELECT count(*)::int AS lines, COALESCE(sum(quantity * unit_price), 0)::text AS revenue FROM order_items WHERE org_id = $1",
        [DEMO_ORG_ID],
      )
    ).rows[0];
    if (demoTotals.lines === 0) throw new Error("The demo company has no data. Run npm run db:migrate first.");

    const source = {
      categories: await readJson(client, "SELECT COALESCE(jsonb_agg(jsonb_build_object('name', name) ORDER BY category_id), '[]') AS rows FROM categories WHERE org_id = $1"),
      customers: await readJson(client, "SELECT COALESCE(jsonb_agg(jsonb_build_object('name', name, 'email', email, 'city', city) ORDER BY customer_id), '[]') AS rows FROM customers WHERE org_id = $1"),
      products: await readJson(
        client,
        `SELECT COALESCE(jsonb_agg(jsonb_build_object('name', p.name, 'category', c.name, 'list_price', p.list_price, 'description', p.description) ORDER BY p.product_id), '[]') AS rows
           FROM products p JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id WHERE p.org_id = $1`,
      ),
      orders: await readJson(
        client,
        `SELECT COALESCE(jsonb_agg(jsonb_build_object('order_id', o.order_id, 'email', c.email, 'order_date', o.order_date) ORDER BY o.order_id), '[]') AS rows
           FROM orders o JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id WHERE o.org_id = $1`,
      ),
      orderItems: await readJson(
        client,
        `SELECT COALESCE(jsonb_agg(jsonb_build_object('order_id', i.order_id, 'line_no', i.line_no, 'product', p.name, 'quantity', i.quantity, 'unit_price', i.unit_price) ORDER BY i.order_id, i.line_no), '[]') AS rows
           FROM order_items i JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id WHERE i.org_id = $1`,
      ),
      flatSales: await readJson(client, "SELECT COALESCE(jsonb_agg(to_jsonb(f) - 'org_id' ORDER BY order_id, line_no), '[]') AS rows FROM staging.flat_sales f WHERE org_id = $1"),
    };

    // --- 2. As the new company: check it is empty, then write the copies. ---
    await setTenant(client, orgId);
    const existing = await client.query(
      `SELECT (SELECT count(*) FROM customers  WHERE org_id = $1)::int
            + (SELECT count(*) FROM categories WHERE org_id = $1)::int
            + (SELECT count(*) FROM products   WHERE org_id = $1)::int
            + (SELECT count(*) FROM orders     WHERE org_id = $1)::int
            + (SELECT count(*) FROM staging.flat_sales WHERE org_id = $1)::int AS n`,
      [orgId],
    );
    // Seeding twice would double the data or fail half way, so refuse instead.
    if (existing.rows[0].n > 0) {
      throw new Error(`Company ${orgId} already has sales data. Nothing was copied.`);
    }

    // $1 is the new company and $2 the rows read above, in every statement.
    const run = async (sql: string, rows: unknown[]) => (await client.query(sql, [orgId, JSON.stringify(rows)])).rowCount ?? 0;
    const categories = await run(
      `INSERT INTO categories (org_id, name)
       SELECT $1::text, r.name
         FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS e(value, ord),
              LATERAL jsonb_to_record(e.value) AS r(name text)
        ORDER BY e.ord`,
      source.categories,
    );
    const customers = await run(
      `INSERT INTO customers (org_id, name, email, city)
       SELECT $1::text, r.name, r.email, r.city
         FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS e(value, ord),
              LATERAL jsonb_to_record(e.value) AS r(name text, email text, city text)
        ORDER BY e.ord`,
      source.customers,
    );
    const products = await run(
      `INSERT INTO products (org_id, category_id, name, list_price, description)
       SELECT $1::text, c.category_id, r.name, r.list_price, r.description
         FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS e(value, ord),
              LATERAL jsonb_to_record(e.value) AS r(name text, category text, list_price numeric, description text)
         JOIN categories c ON c.org_id = $1 AND c.name = r.category
        ORDER BY e.ord`,
      source.products,
    );
    const orders = await run(
      `INSERT INTO orders (org_id, order_id, customer_id, order_date)
       SELECT $1::text, r.order_id, c.customer_id, r.order_date
         FROM jsonb_to_recordset($2::jsonb) AS r(order_id int, email text, order_date date)
         JOIN customers c ON c.org_id = $1 AND c.email = r.email`,
      source.orders,
    );
    const orderItems = await run(
      `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       SELECT $1::text, r.order_id, r.line_no, p.product_id, r.quantity, r.unit_price
         FROM jsonb_to_recordset($2::jsonb) AS r(order_id int, line_no int, product text, quantity int, unit_price numeric)
         JOIN products p ON p.org_id = $1 AND p.name = r.product`,
      source.orderItems,
    );
    const flatSales = await run(
      `INSERT INTO staging.flat_sales
         (org_id, order_id, line_no, order_date, customer_name, customer_email, customer_city,
          product_name, product_category, product_price, quantity)
       SELECT $1::text, r.order_id, r.line_no, r.order_date, r.customer_name, r.customer_email, r.customer_city,
              r.product_name, r.product_category, r.product_price, r.quantity
         FROM jsonb_to_recordset($2::jsonb)
           AS r(order_id int, line_no int, order_date date, customer_name text, customer_email text, customer_city text,
                product_name text, product_category text, product_price numeric, quantity int)`,
      source.flatSales,
    );

    // Nothing may be lost: the copy must hold exactly the demo's lines and money.
    const mine = (
      await client.query(
        "SELECT count(*)::int AS lines, COALESCE(sum(quantity * unit_price), 0)::text AS revenue FROM order_items WHERE org_id = $1",
        [orgId],
      )
    ).rows[0];
    if (mine.lines !== demoTotals.lines || mine.revenue !== demoTotals.revenue) {
      throw new Error("The copy does not match the demo company. Nothing was copied.");
    }

    await client.query("COMMIT");
    return { categories, customers, products, orders, orderItems, flatSales };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}
