import type { Client } from "pg";
import type { Cell, Question, Row } from "./questions";

// compare_designs: set the same question's two answers side by side, and look
// in the flat spreadsheet for the flaws that explain any difference. Everything
// here reads only the caller's company (org_id = $1).

export interface ValueDifference {
  row: string;
  column: string;
  flat: Cell;
  normalized: Cell;
}

export interface Comparison {
  identicalRows: number;
  onlyInFlat: Row[];
  onlyInNormalized: Row[];
  differentValues: ValueDifference[];
  // True when a list below was cut at MAX_LISTED.
  truncated: boolean;
}

const MAX_LISTED = 15;

const keyOf = (question: Question, row: Row) => question.key.map((column) => String(row[column])).join(" | ");

// Rows are matched by the question's key column(s). The rest of each row is compared value by value.
export function compareRows(question: Question, flat: Row[], normalized: Row[]): Comparison {
  const normalizedByKey = new Map(normalized.map((row) => [keyOf(question, row), row]));
  const seen = new Set<string>();

  let identicalRows = 0;
  const onlyInFlat: Row[] = [];
  const differentValues: ValueDifference[] = [];

  for (const row of flat) {
    const key = keyOf(question, row);
    const other = normalizedByKey.get(key);
    if (!other) {
      onlyInFlat.push(row);
      continue;
    }
    seen.add(key);
    const differing = question.columns.filter((column) => row[column] !== other[column]);
    if (differing.length === 0) identicalRows++;
    for (const column of differing) {
      differentValues.push({ row: key, column, flat: row[column] ?? null, normalized: other[column] ?? null });
    }
  }
  const onlyInNormalized = normalized.filter((row) => !seen.has(keyOf(question, row)));

  const truncated =
    onlyInFlat.length > MAX_LISTED || onlyInNormalized.length > MAX_LISTED || differentValues.length > MAX_LISTED;
  return {
    identicalRows,
    onlyInFlat: onlyInFlat.slice(0, MAX_LISTED),
    onlyInNormalized: onlyInNormalized.slice(0, MAX_LISTED),
    differentValues: differentValues.slice(0, MAX_LISTED),
    truncated,
  };
}

export type AnomalyKind = "several_values_in_a_cell" | "update" | "price" | "delete" | "insert" | "repeated_data";

export interface Anomaly {
  kind: AnomalyKind;
  // The normal form or problem it belongs to, in plain words.
  problem: string;
  finding: string;
  count: number;
  examples: string[];
}

interface CountRow {
  n: number;
  examples: string[] | null;
}

// Fixed queries over the caller's flat spreadsheet. $1 is the company.
const SQL = {
  severalValues: `
    SELECT count(*)::int AS n, (array_agg(product_name ORDER BY order_id, line_no))[1:3] AS examples
    FROM staging.flat_sales
    WHERE org_id = $1 AND (product_name LIKE '%,%' OR product_category LIKE '%,%')`,
  customersInSeveralCities: `
    SELECT count(*)::int AS n, (array_agg(customer_name || ' (' || cities || ')' ORDER BY customer_name))[1:3] AS examples
    FROM (
      SELECT customer_name, string_agg(DISTINCT customer_city, ' and ' ORDER BY customer_city) AS cities
      FROM staging.flat_sales WHERE org_id = $1
      GROUP BY customer_name HAVING count(DISTINCT customer_city) > 1
    ) t`,
  productsAtSeveralPrices: `
    SELECT count(*)::int AS n, (array_agg(product_name || ' (' || prices || ')' ORDER BY product_name))[1:3] AS examples
    FROM (
      SELECT product_name, string_agg(DISTINCT product_price::text, ' and ' ORDER BY product_price::text) AS prices
      FROM staging.flat_sales WHERE org_id = $1 AND product_name NOT LIKE '%,%'
      GROUP BY product_name HAVING count(DISTINCT product_price) > 1
    ) t`,
  customersOnOneOrder: `
    SELECT count(*)::int AS n, (array_agg(customer_name ORDER BY customer_name))[1:3] AS examples
    FROM (
      SELECT customer_name FROM staging.flat_sales WHERE org_id = $1
      GROUP BY customer_name HAVING count(DISTINCT order_id) = 1
    ) t`,
  productsOnOneOrder: `
    SELECT count(*)::int AS n, (array_agg(product_name ORDER BY product_name))[1:3] AS examples
    FROM (
      SELECT product_name FROM staging.flat_sales WHERE org_id = $1 AND product_name NOT LIKE '%,%'
      GROUP BY product_name HAVING count(DISTINCT order_id) = 1
    ) t`,
  repetition: `
    SELECT count(*)::int AS lines, count(DISTINCT customer_name)::int AS customers
    FROM staging.flat_sales WHERE org_id = $1`,
  withoutOrders: `
    SELECT
      (SELECT count(*) FROM products p WHERE p.org_id = $1 AND NOT EXISTS
        (SELECT 1 FROM order_items oi WHERE oi.org_id = p.org_id AND oi.product_id = p.product_id))::int AS products,
      (SELECT count(*) FROM customers c WHERE c.org_id = $1 AND NOT EXISTS
        (SELECT 1 FROM orders o WHERE o.org_id = c.org_id AND o.customer_id = c.customer_id))::int AS customers`,
};

async function counted(client: Client, sql: string, orgId: string): Promise<{ n: number; examples: string[] }> {
  const row = (await client.query<CountRow>(sql, [orgId])).rows[0];
  return { n: row?.n ?? 0, examples: row?.examples ?? [] };
}

// Looks in the company's flat spreadsheet for each flaw of the flat design.
export async function scanAnomalies(client: Client, orgId: string): Promise<Anomaly[]> {
  const found: Anomaly[] = [];

  const several = await counted(client, SQL.severalValues, orgId);
  if (several.n > 0) {
    found.push({
      kind: "several_values_in_a_cell",
      problem: "First normal form: a cell holds more than one value",
      finding: `${several.n} line(s) put several products in one cell, so the products are counted as one odd "product" and their categories are mixed.`,
      count: several.n,
      examples: several.examples,
    });
  }

  const cities = await counted(client, SQL.customersInSeveralCities, orgId);
  if (cities.n > 0) {
    found.push({
      kind: "update",
      problem: "Update anomaly: the same fact is stored on many rows and they disagree",
      finding: `${cities.n} customer(s) appear with more than one city, because a change was made on some of their rows and not all. Nothing in the spreadsheet says which city is right.`,
      count: cities.n,
      examples: cities.examples,
    });
  }

  const prices = await counted(client, SQL.productsAtSeveralPrices, orgId);
  if (prices.n > 0) {
    found.push({
      kind: "price",
      problem: "No catalog price: today's price and past sale prices are mixed together",
      finding: `${prices.n} product(s) were sold at more than one price. The spreadsheet has no catalog price: you cannot tell today's price from an old sale's price. The normalized design keeps both on purpose (list_price and unit_price).`,
      count: prices.n,
      examples: prices.examples,
    });
  }

  const oneCustomer = await counted(client, SQL.customersOnOneOrder, orgId);
  const oneProduct = await counted(client, SQL.productsOnOneOrder, orgId);
  if (oneCustomer.n + oneProduct.n > 0) {
    found.push({
      kind: "delete",
      problem: "Delete anomaly: deleting one order also deletes the only record of a customer or product",
      finding: `${oneCustomer.n} customer(s) and ${oneProduct.n} product(s) exist only on a single order. Deleting that order would erase them completely.`,
      count: oneCustomer.n + oneProduct.n,
      examples: [...oneCustomer.examples, ...oneProduct.examples].slice(0, 3),
    });
  }

  const idle = (await client.query<{ products: number; customers: number }>(SQL.withoutOrders, [orgId])).rows[0];
  found.push({
    kind: "insert",
    problem: "Insert anomaly: a product or customer cannot be stored until it has an order",
    finding: `The flat table has no place for a product or customer without an order, because every row is an order line. The normalized tables hold ${idle?.products ?? 0} product(s) and ${idle?.customers ?? 0} customer(s) with no orders yet, which the flat table could not.`,
    count: (idle?.products ?? 0) + (idle?.customers ?? 0),
    examples: [],
  });

  const repeats = (await client.query<{ lines: number; customers: number }>(SQL.repetition, [orgId])).rows[0];
  if (repeats && repeats.customers > 0) {
    found.push({
      kind: "repeated_data",
      problem: "Repeated data: the same facts are stored again on every row",
      finding: `${repeats.customers} customer(s) have their name, email and city copied onto ${repeats.lines} lines. In the normalized design each customer is one row.`,
      count: repeats.lines,
      examples: [],
    });
  }

  return found;
}
