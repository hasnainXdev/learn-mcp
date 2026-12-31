import type { Client } from "pg";
import { emitOrderEvents } from "../events/emit";

// Creating an order, as ONE transaction (the caller opens it with forTenant and { write: true }).
// Either the order and every one of its lines are saved, or nothing is.
//
// The caller's company comes from the verified token, never from the input, and
// every statement below carries it. A customer or product that does not exist and
// one that belongs to ANOTHER company give the identical "not found": the
// queries only ever look inside the caller's company, so there is nothing else to say.

export interface LineInput {
  product_id?: number;
  product_name?: string;
  quantity: number;
}

export interface OrderInput {
  customer_id?: number;
  customer_name?: string;
  order_date: string;
  items: LineInput[];
}

export interface CreatedLine {
  line_no: number;
  product_id: number;
  product: string;
  quantity: number;
  unit_price: number;
  line_total: number;
}

export interface CreatedOrder {
  order_id: number;
  order_date: string;
  customer_id: number;
  customer: string;
  city: string;
  lines: CreatedLine[];
  units: number;
  total: number;
}

export type CreateResult = { ok: true; order: CreatedOrder } | { ok: false; problems: string[] };

// Order numbers start at 1001 in every company (the sample year is 1001 to 1120).
const FIRST_ORDER_NUMBER = 1001;

const cents = (amount: number) => Math.round(amount * 100);

export async function createOrder(client: Client, orgId: string, input: OrderInput): Promise<CreateResult> {
  // Two orders created at the same moment must not take the same number. This lock
  // is held until the end of the transaction and is per company, so one company's
  // orders never wait for another's. (A transaction-level lock also works through
  // a connection pool, which a session-level one does not.)
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`order-number:${orgId}`]);

  const problems: string[] = [];

  // --- the customer, by id or by exact name ---
  const customers = (
    await client.query<{ customer_id: number; name: string; city: string }>(
      `SELECT customer_id, name, city FROM customers
        WHERE org_id = $1 AND (customer_id = $2::int OR lower(name) = lower($3::text))
        ORDER BY customer_id LIMIT 2`,
      [orgId, input.customer_id ?? null, input.customer_name ?? null],
    )
  ).rows;
  const customerLabel = input.customer_id !== undefined ? `Customer ${input.customer_id}` : `Customer "${input.customer_name}"`;
  if (customers.length === 0) {
    problems.push(
      `${customerLabel} was not found. Find the customer_id with list_orders (every order shows its customer_id), or give the customer's exact name as customer_name.`,
    );
  } else if (customers.length > 1) {
    problems.push(`More than one customer is called "${input.customer_name}". Give the customer_id instead (list_orders shows it).`);
  }

  // --- the products, by id or by exact name ---
  const wantedIds = input.items.flatMap((item) => (item.product_id !== undefined ? [item.product_id] : []));
  const wantedNames = input.items.flatMap((item) => (item.product_name !== undefined ? [item.product_name.toLowerCase()] : []));
  const products = (
    await client.query<{ product_id: number; name: string }>(
      `SELECT product_id, name FROM products
        WHERE org_id = $1 AND (product_id = ANY($2::int[]) OR lower(name) = ANY($3::text[]))`,
      [orgId, wantedIds, wantedNames],
    )
  ).rows;

  const resolved: { product_id: number; name: string; quantity: number }[] = [];
  const missing: string[] = [];
  for (const item of input.items) {
    const matches =
      item.product_id !== undefined
        ? products.filter((p) => p.product_id === item.product_id)
        : products.filter((p) => p.name.toLowerCase() === item.product_name?.toLowerCase());
    const label = item.product_id !== undefined ? `product_id ${item.product_id}` : `"${item.product_name}"`;
    if (matches.length === 0) missing.push(label);
    else if (matches.length > 1) problems.push(`More than one product is called ${label}. Use its product_id instead.`);
    else resolved.push({ product_id: matches[0].product_id, name: matches[0].name, quantity: item.quantity });
  }
  if (missing.length > 0) {
    problems.push(
      `Product not found: ${missing.join(", ")}. Use a product's exact name as product_name (for example one returned by get_sales_summary with group_by product) or a valid product_id.`,
    );
  }

  // The same product on two lines, however it was named, is almost always a
  // mistake, and the order's lines are unique per product.
  const seen = new Set<number>();
  for (const line of resolved) {
    if (seen.has(line.product_id)) {
      problems.push(`"${line.name}" is on more than one line. Combine them into one line with the total quantity.`);
    }
    seen.add(line.product_id);
  }

  if (problems.length > 0) return { ok: false, problems };

  const customer = customers[0];
  const { rows: next } = await client.query<{ id: number }>(
    "SELECT COALESCE(max(order_id), $2::int - 1) + 1 AS id FROM orders WHERE org_id = $1",
    [orgId, FIRST_ORDER_NUMBER],
  );
  const orderId = next[0].id;

  await client.query("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, $4::date)", [
    orgId,
    orderId,
    customer.customer_id,
    input.order_date,
  ]);

  // The price is copied from the product's CURRENT list price by this very
  // statement, so what the line is charged and what the catalog says cannot
  // differ, and a later price change never touches this sale (step 5's design:
  // unit_price is what was charged, list_price is today's catalog price).
  const inserted = await client.query<{ line_no: number; product_id: number; quantity: number; unit_price: number }>(
    `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
     SELECT $1::text, $2::int, t.line_no, t.product_id, t.quantity, p.list_price
       FROM unnest($3::int[], $4::int[], $5::int[]) AS t(line_no, product_id, quantity)
       JOIN products p ON p.org_id = $1::text AND p.product_id = t.product_id
     RETURNING line_no, product_id, quantity, unit_price::float8 AS unit_price`,
    [
      orgId,
      orderId,
      resolved.map((_, index) => index + 1),
      resolved.map((line) => line.product_id),
      resolved.map((line) => line.quantity),
    ],
  );
  // A product that vanished between the lookup and the insert would leave a line
  // out. Throwing rolls back the order too, so there is never a half-built order.
  if (inserted.rows.length !== resolved.length) {
    throw new Error("order lines were not all inserted");
  }

  const nameOf = new Map(resolved.map((line) => [line.product_id, line.name]));
  const lines: CreatedLine[] = inserted.rows
    .sort((a, b) => a.line_no - b.line_no)
    .map((row) => ({
      line_no: row.line_no,
      product_id: row.product_id,
      product: nameOf.get(row.product_id) ?? "",
      quantity: row.quantity,
      unit_price: row.unit_price,
      line_total: cents(row.unit_price) * row.quantity / 100,
    }));

  const created: CreatedOrder = {
      order_id: orderId,
      order_date: input.order_date,
      customer_id: customer.customer_id,
      customer: customer.name,
      city: customer.city,
      lines,
      units: lines.reduce((sum, line) => sum + line.quantity, 0),
      // Added in whole cents, so the total is exact.
      total: lines.reduce((sum, line) => sum + cents(line.unit_price) * line.quantity, 0) / 100,
  };
  // The events about this order are written in the same transaction (the outbox, src/events/emit.ts):
  // an order that rolls back sends nothing, and an order that commits always has its events.
  await emitOrderEvents(client, orgId, created);
  return { ok: true, order: created };
}
