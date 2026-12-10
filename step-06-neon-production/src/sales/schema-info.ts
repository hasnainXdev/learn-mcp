import type { Client } from "pg";

// What describe_schema reports: the shape of the sales tables, read from
// Postgres's own catalog, so it can never drift from the real schema. The list
// of tables is fixed here. The model picks one by its short id; it never
// supplies a table name that reaches SQL.

export const TABLE_IDS = [
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
  "flat_sales",
] as const;
export type TableId = (typeof TABLE_IDS)[number];

const TABLES: Record<TableId, { qualified: string; description: string }> = {
  customers: {
    qualified: "public.customers",
    description: "One row per customer (a shop that buys from the company). Name, email and city are stored once here.",
  },
  categories: { qualified: "public.categories", description: "One row per product category." },
  products: {
    qualified: "public.products",
    description: "One row per product, with its category and today's catalog price (list_price).",
  },
  orders: {
    qualified: "public.orders",
    description: "One row per order: which customer ordered, and on what date. The lines are in order_items.",
  },
  order_items: {
    qualified: "public.order_items",
    description: "One row per line of an order: which product, how many, and the price charged on that sale (unit_price).",
  },
  flat_sales: {
    qualified: "staging.flat_sales",
    description:
      "The original flat spreadsheet, kept for comparison: one row per order line, with the customer's and the product's details repeated on every row. It is the not-normalized design.",
  },
};

// Notes on columns whose meaning is not obvious from the name.
const COLUMN_NOTES: Record<string, string> = {
  "public.products.list_price": "Today's catalog price. What a past sale was charged is order_items.unit_price.",
  "public.order_items.unit_price":
    "The price charged on this sale. A copy of the product price on purpose, so a later price change never rewrites past revenue.",
  "public.order_items.line_no": "Position of the line on its order, starting at 1.",
  "public.orders.order_id": "The order number. Each company numbers its own orders.",
  "staging.flat_sales.product_name": "Can hold several products in one cell in a few rows (breaks first normal form).",
  "staging.flat_sales.customer_city": "Repeated on every row, and can disagree between rows of the same customer.",
};

export interface ColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
  note?: string;
}

export interface TableInfo {
  table: string;
  description: string;
  rowsInYourCompany: number;
  columns: ColumnInfo[];
  primaryKey: string[];
  foreignKeys: { columns: string[]; references: { table: string; columns: string[] } }[];
  uniqueKeys: string[][];
  checks: string[];
}

interface ColumnRow {
  qualified: string;
  column_name: string;
  data_type: string;
  nullable: boolean;
}
interface ConstraintRow {
  qualified: string;
  contype: "p" | "f" | "u" | "c";
  columns: string[] | null;
  ref_table: string | null;
  ref_columns: string[] | null;
  definition: string;
}

// $1 is the list of qualified table names; each query reads the catalog only.
const COLUMNS_SQL = `
  SELECT n.nspname || '.' || c.relname AS qualified, a.attname AS column_name,
         format_type(a.atttypid, a.atttypmod) AS data_type, NOT a.attnotnull AS nullable
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname || '.' || c.relname = ANY($1::text[]) AND a.attnum > 0 AND NOT a.attisdropped
  ORDER BY 1, a.attnum`;

const CONSTRAINTS_SQL = `
  SELECT n.nspname || '.' || c.relname AS qualified, k.contype,
    (SELECT array_agg(a.attname::text ORDER BY u.ord)
       FROM unnest(k.conkey) WITH ORDINALITY u(attnum, ord)
       JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.attnum) AS columns,
    (SELECT rn.nspname || '.' || rc.relname FROM pg_class rc JOIN pg_namespace rn ON rn.oid = rc.relnamespace
      WHERE rc.oid = k.confrelid) AS ref_table,
    (SELECT array_agg(a.attname::text ORDER BY u.ord)
       FROM unnest(k.confkey) WITH ORDINALITY u(attnum, ord)
       JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = u.attnum) AS ref_columns,
    pg_get_constraintdef(k.oid) AS definition
  FROM pg_constraint k
  JOIN pg_class c ON c.oid = k.conrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname || '.' || c.relname = ANY($1::text[]) AND k.contype IN ('p', 'f', 'u', 'c')
  ORDER BY 1, k.contype, k.conname`;

// How many rows the company has in each table. $1 is the company.
const COUNTS_SQL = `
  SELECT 'public.customers' AS qualified, count(*)::int AS n FROM customers WHERE org_id = $1
  UNION ALL SELECT 'public.categories', count(*)::int FROM categories WHERE org_id = $1
  UNION ALL SELECT 'public.products', count(*)::int FROM products WHERE org_id = $1
  UNION ALL SELECT 'public.orders', count(*)::int FROM orders WHERE org_id = $1
  UNION ALL SELECT 'public.order_items', count(*)::int FROM order_items WHERE org_id = $1
  UNION ALL SELECT 'staging.flat_sales', count(*)::int FROM staging.flat_sales WHERE org_id = $1`;

const shortName = (qualified: string) => (qualified.startsWith("public.") ? qualified.slice("public.".length) : qualified);

export async function describeTables(client: Client, orgId: string, only?: TableId): Promise<TableInfo[]> {
  const ids = only ? [only] : [...TABLE_IDS];
  const qualified = ids.map((id) => TABLES[id].qualified);

  const columns = (await client.query<ColumnRow>(COLUMNS_SQL, [qualified])).rows;
  const constraints = (await client.query<ConstraintRow>(CONSTRAINTS_SQL, [qualified])).rows;
  const counts = new Map(
    (await client.query<{ qualified: string; n: number }>(COUNTS_SQL, [orgId])).rows.map((r) => [r.qualified, r.n]),
  );

  return ids.map((id) => {
    const name = TABLES[id].qualified;
    const mine = constraints.filter((c) => c.qualified === name);
    return {
      table: shortName(name),
      description: TABLES[id].description,
      rowsInYourCompany: counts.get(name) ?? 0,
      columns: columns
        .filter((c) => c.qualified === name)
        .map((c) => ({
          name: c.column_name,
          type: c.data_type,
          nullable: c.nullable,
          ...(COLUMN_NOTES[`${name}.${c.column_name}`] ? { note: COLUMN_NOTES[`${name}.${c.column_name}`] } : {}),
        })),
      primaryKey: mine.find((c) => c.contype === "p")?.columns ?? [],
      foreignKeys: mine
        .filter((c) => c.contype === "f")
        .map((c) => ({
          columns: c.columns ?? [],
          references: { table: shortName(c.ref_table ?? ""), columns: c.ref_columns ?? [] },
        })),
      uniqueKeys: mine.filter((c) => c.contype === "u").map((c) => c.columns ?? []),
      checks: mine.filter((c) => c.contype === "c").map((c) => c.definition),
    };
  });
}
