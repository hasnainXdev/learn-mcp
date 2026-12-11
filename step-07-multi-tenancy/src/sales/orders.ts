import { Buffer } from "node:buffer";
import type { Client } from "pg";
import { z } from "zod";
import { dateSchema } from "./filters";

// The query and the paging rules behind list_orders. Like the ten business
// questions, it is FIXED SQL: the model sets typed filters, and every value
// reaches Postgres as a bound parameter, never as part of the SQL text.

export interface OrderRow {
  order_id: number;
  order_date: string;
  customer_id: number;
  customer: string;
  city: string;
  lines: number;
  units: number;
  total: number;
}

export interface OrderFilters {
  from?: string;
  to?: string;
  customer?: string;
  product?: string;
  limit: number;
  cursor?: Cursor;
  // Who is asking. It goes into the next page's cursor, never into the SQL.
  userId: string;
}

// --- The cursor ------------------------------------------------------------
//
// Pages use a KEYSET cursor, not OFFSET. A cursor is the position of the last
// order the model saw: its date and number. The next page is "orders older than
// that", so a new order arriving between two calls cannot shift a row onto both
// pages or off both, which OFFSET would do. It is also fast: the database starts
// at the position instead of counting past every earlier row.
//
// The cursor is an opaque string to the model. It also records WHO it was made
// for: the company (o) and the person (u). The tool refuses a cursor made for
// anyone else (book lesson 18.12, rule 4), because it marks a place in one
// person's list and would tell another person what the first was looking at.
// It holds no secret and is not signed: a forged one can still only move within
// the rows the caller may see (the query always adds the caller's company, and
// row-level security adds it again). Sealing it with an HMAC is step 16's job.

const cursorSchema = z.object({
  d: dateSchema,
  id: z.number().int().positive(),
  o: z.string().min(1),
  u: z.string().min(1),
});
export type Cursor = z.infer<typeof cursorSchema>;

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

// Returns the cursor, or undefined when the text is not one this server made.
export function decodeCursor(text: string): Cursor | undefined {
  try {
    const parsed = cursorSchema.safeParse(JSON.parse(Buffer.from(text, "base64url").toString("utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

// --- The text filters ------------------------------------------------------
//
// "customer" and "product" match a piece of the name. In LIKE, % and _ are
// wildcards, so a search for "50%" must not match everything: escape them, and
// the backslash that escapes, before wrapping the text in %...%.
export function containsPattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, "\\$&")}%`;
}

// $1 company
// $2 from   $3 to      (dates, or NULL)
// $4 customer pattern  (matches the customer's name or email, or NULL)
// $5 product pattern   (matches any product on the order, or NULL)
// $6 cursor date  $7 cursor order number   (or NULL for the first page)
// $8 how many rows to fetch (one more than the page, to know if there is a next page)
//
// The product filter asks "does the order have a line for such a product?" and
// does not join the lines in, so an order that matches still shows ALL its lines
// and its full total, not only the matching product's share.
const LIST_ORDERS = `
  SELECT o.order_id,
         to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
         o.customer_id,
         c.name AS customer,
         c.city AS city,
         count(*)::int AS lines,
         sum(oi.quantity)::int AS units,
         round(sum(oi.quantity * oi.unit_price), 2)::float8 AS total
  FROM orders o
  JOIN customers c    ON c.org_id = o.org_id  AND c.customer_id = o.customer_id
  JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  WHERE o.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)
    AND ($4::text IS NULL OR c.name ILIKE $4::text ESCAPE '\\' OR c.email ILIKE $4::text ESCAPE '\\')
    AND ($5::text IS NULL OR EXISTS (
          SELECT 1
          FROM order_items x
          JOIN products p ON p.org_id = x.org_id AND p.product_id = x.product_id
          WHERE x.org_id = o.org_id AND x.order_id = o.order_id
            AND p.name ILIKE $5::text ESCAPE '\\'))
    AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::int))
  GROUP BY o.order_id, o.order_date, o.customer_id, c.name, c.city
  ORDER BY o.order_date DESC, o.order_id DESC
  LIMIT $8`;

export interface OrdersPage {
  orders: OrderRow[];
  // The cursor for the next page, or null when this was the last one.
  nextCursor: string | null;
}

export async function listOrders(client: Client, orgId: string, filters: OrderFilters): Promise<OrdersPage> {
  const result = await client.query<OrderRow>(LIST_ORDERS, [
    orgId,
    filters.from ?? null,
    filters.to ?? null,
    filters.customer ? containsPattern(filters.customer) : null,
    filters.product ? containsPattern(filters.product) : null,
    filters.cursor?.d ?? null,
    filters.cursor?.id ?? null,
    filters.limit + 1,
  ]);

  const hasMore = result.rows.length > filters.limit;
  const orders = result.rows.slice(0, filters.limit);
  const last = orders.at(-1);
  return {
    orders,
    nextCursor: hasMore && last ? encodeCursor({ d: last.order_date, id: last.order_id, o: orgId, u: filters.userId }) : null,
  };
}
