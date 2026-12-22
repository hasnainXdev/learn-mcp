import type { Client } from "pg";
import { N_DATES, runQuestion, type QuestionId, type Row } from "./questions";

// The queries behind get_sales_summary. The three groupings are NOT new SQL:
// each one is a question answer_business_question already answers, so the two
// tools can never disagree about the same month, product or customer.

export const GROUP_BY = ["month", "product", "customer"] as const;
export type GroupBy = (typeof GROUP_BY)[number];

const QUESTION_FOR: Record<GroupBy, QuestionId> = {
  month: "monthly_revenue",
  product: "top_products",
  customer: "best_customers",
};

// The whole period's totals. They come from their own query, not from adding up
// the rows below, because those rows are cut to `limit` and would add up short.
// $1 company, $2 from, $3 to (the same date filter every question uses).
const PERIOD_TOTAL = `
  SELECT count(DISTINCT o.order_id)::int AS orders,
         COALESCE(round(sum(oi.quantity * oi.unit_price), 2), 0)::float8 AS revenue
  FROM orders o
  JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  WHERE o.org_id = $1 AND ${N_DATES}`;

export interface SummaryFilters {
  from?: string;
  to?: string;
  limit: number;
}

export interface SalesSummary {
  columns: string[];
  rows: Row[];
  // True when more groups matched than `limit` allows to be shown.
  truncated: boolean;
  total: { orders: number; revenue: number };
}

export const SUMMARY_COLUMNS: Record<GroupBy, string[]> = {
  month: ["month", "orders", "revenue"],
  product: ["product", "category", "units", "revenue"],
  customer: ["customer", "city", "orders", "revenue"],
};

export async function salesSummary(
  client: Client,
  orgId: string,
  groupBy: GroupBy,
  filters: SummaryFilters,
): Promise<SalesSummary> {
  const id = QUESTION_FOR[groupBy];

  // Ask for one more group than will be shown, to know whether some were left out.
  // (Months are listed oldest first and always come back whole, up to 120.)
  const fetched = await runQuestion(client, id, "normalized", orgId, { from: filters.from, to: filters.to, limit: filters.limit + 1 });

  const truncated = fetched.length > filters.limit;
  // Months come oldest first, so keep the most recent ones: they are what people
  // ask about. Products and customers come best first, so keep the top.
  const rows: Row[] = groupBy === "month" && truncated ? fetched.slice(-filters.limit) : fetched.slice(0, filters.limit);

  const total = (await client.query<{ orders: number; revenue: number }>(PERIOD_TOTAL, [orgId, filters.from ?? null, filters.to ?? null])).rows[0];
  return { columns: SUMMARY_COLUMNS[groupBy], rows, truncated, total };
}

// Does this company have any sales at all? Tells "no sales matched" from "no data loaded".
export async function hasSalesData(client: Client, orgId: string): Promise<boolean> {
  const { rows } = await client.query<{ has: boolean }>("SELECT EXISTS (SELECT 1 FROM orders WHERE org_id = $1) AS has", [orgId]);
  return Boolean(rows[0]?.has);
}
