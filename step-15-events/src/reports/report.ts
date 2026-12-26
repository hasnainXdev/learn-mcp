import { z } from "zod";

// What one page (one month) of the report returns, and how the pages become the report.
// Every Workflow step's result is saved by Cloudflare, so these stay small: totals and
// the groups, never the order rows.

export const monthPartSchema = z.object({
  month: z.string(),
  orders: z.number(),
  revenue: z.number(),
  products: z.array(z.object({ product: z.string(), category: z.string(), units: z.number(), revenue: z.number() })),
  customers: z.array(z.object({ customer: z.string(), orders: z.number(), revenue: z.number() })),
});
export type MonthPart = z.infer<typeof monthPartSchema>;

export const TOP = 10;

export const reportSchema = z.object({
  period: z.object({ from: z.string(), to: z.string() }),
  total: z.object({ orders: z.number(), revenue: z.number() }),
  by_month: z.array(z.object({ month: z.string(), orders: z.number(), revenue: z.number() })),
  top_products: z.array(z.object({ product: z.string(), category: z.string(), units: z.number(), revenue: z.number() })),
  top_customers: z.array(z.object({ customer: z.string(), orders: z.number(), revenue: z.number() })),
});
export type Report = z.infer<typeof reportSchema>;

const cents = (n: number) => Math.round(n * 100) / 100;

// Adds the pages up. Pure, and the same input always gives the same report, so the step
// that runs it is safe to repeat.
export function buildReport(period: { from: string; to: string }, parts: MonthPart[]): Report {
  const products = new Map<string, { product: string; category: string; units: number; revenue: number }>();
  const customers = new Map<string, { customer: string; orders: number; revenue: number }>();
  for (const part of parts) {
    for (const p of part.products) {
      const row = products.get(p.product) ?? { product: p.product, category: p.category, units: 0, revenue: 0 };
      row.units += p.units;
      row.revenue += p.revenue;
      products.set(p.product, row);
    }
    for (const c of part.customers) {
      const row = customers.get(c.customer) ?? { customer: c.customer, orders: 0, revenue: 0 };
      row.orders += c.orders;
      row.revenue += c.revenue;
      customers.set(c.customer, row);
    }
  }
  const byRevenue = <T extends { revenue: number }>(a: T, b: T) => b.revenue - a.revenue;
  return {
    period,
    total: { orders: parts.reduce((n, p) => n + p.orders, 0), revenue: cents(parts.reduce((n, p) => n + p.revenue, 0)) },
    by_month: parts.map(({ month, orders, revenue }) => ({ month, orders, revenue })),
    top_products: [...products.values()].map((p) => ({ ...p, revenue: cents(p.revenue) })).sort(byRevenue).slice(0, TOP),
    top_customers: [...customers.values()].map((c) => ({ ...c, revenue: cents(c.revenue) })).sort(byRevenue).slice(0, TOP),
  };
}
