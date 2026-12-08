import type { Client } from "pg";

// Copies the demo company's sales into another company, so a signed-in account
// sees data. The logic only (no file or network access), so the command and the
// tests run the same code.
//
// It copies by NAME, not by number: a company's customers, categories and
// products get new ids of their own, and the copied orders and lines are pointed
// at the new ids. Order numbers are kept (each company numbers its own orders).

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

export async function seedCompany(client: Client, orgId: string): Promise<SeedReport> {
  if (!ORG_ID_PATTERN.test(orgId)) {
    throw new Error(`"${orgId}" is not a company id. It has 1 to 64 letters, digits, "-" or "_".`);
  }
  if (orgId === DEMO_ORG_ID) throw new Error("The demo company is the source. Give your own company's id.");

  await client.query("BEGIN");
  try {
    const demo = await client.query("SELECT count(*)::int AS n FROM order_items WHERE org_id = $1", [DEMO_ORG_ID]);
    if (demo.rows[0].n === 0) throw new Error("The demo company has no data. Run npm run db:migrate first.");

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

    const run = async (sql: string) => (await client.query(sql, [orgId, DEMO_ORG_ID])).rowCount ?? 0;
    // $1 is the new company and $2 the demo company in every statement.
    const categories = await run(`
      INSERT INTO categories (org_id, name)
      SELECT $1::text, name FROM categories WHERE org_id = $2 ORDER BY category_id`);
    const customers = await run(`
      INSERT INTO customers (org_id, name, email, city)
      SELECT $1::text, name, email, city FROM customers WHERE org_id = $2 ORDER BY customer_id`);
    const products = await run(`
      INSERT INTO products (org_id, category_id, name, list_price)
      SELECT $1::text, new_cat.category_id, p.name, p.list_price
      FROM products p
      JOIN categories demo_cat ON demo_cat.org_id = p.org_id AND demo_cat.category_id = p.category_id
      JOIN categories new_cat  ON new_cat.org_id = $1 AND new_cat.name = demo_cat.name
      WHERE p.org_id = $2 ORDER BY p.product_id`);
    const orders = await run(`
      INSERT INTO orders (org_id, order_id, customer_id, order_date)
      SELECT $1::text, o.order_id, new_c.customer_id, o.order_date
      FROM orders o
      JOIN customers demo_c ON demo_c.org_id = o.org_id AND demo_c.customer_id = o.customer_id
      JOIN customers new_c  ON new_c.org_id = $1 AND new_c.email = demo_c.email
      WHERE o.org_id = $2 ORDER BY o.order_id`);
    const orderItems = await run(`
      INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
      SELECT $1::text, i.order_id, i.line_no, new_p.product_id, i.quantity, i.unit_price
      FROM order_items i
      JOIN products demo_p ON demo_p.org_id = i.org_id AND demo_p.product_id = i.product_id
      JOIN products new_p  ON new_p.org_id = $1 AND new_p.name = demo_p.name
      WHERE i.org_id = $2 ORDER BY i.order_id, i.line_no`);

    const flatSales = await run(`
      INSERT INTO staging.flat_sales
        (org_id, order_id, line_no, order_date, customer_name, customer_email, customer_city,
         product_name, product_category, product_price, quantity)
      SELECT $1::text, order_id, line_no, order_date, customer_name, customer_email, customer_city,
             product_name, product_category, product_price, quantity
      FROM staging.flat_sales WHERE org_id = $2 ORDER BY order_id, line_no`);

    // Nothing may be lost: the copy must hold exactly the demo's lines and money.
    const totals = await client.query(
      `SELECT org_id, count(*)::int AS lines, sum(quantity * unit_price) AS revenue
       FROM order_items WHERE org_id IN ($1, $2) GROUP BY org_id`,
      [orgId, DEMO_ORG_ID],
    );
    const [mine, theirs] = [orgId, DEMO_ORG_ID].map((id) => totals.rows.find((r) => r.org_id === id));
    if (!mine || !theirs || mine.lines !== theirs.lines || mine.revenue !== theirs.revenue) {
      throw new Error("The copy does not match the demo company. Nothing was copied.");
    }

    await client.query("COMMIT");
    return { categories, customers, products, orders, orderItems, flatSales };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}
