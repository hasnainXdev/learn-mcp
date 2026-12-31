import type { Client } from "pg";
import { z } from "zod";
import type { Draft } from "../state/draft";
import { forecastPanel } from "./forecast-panel";
import { type Period, previousPeriod } from "./period";
import { salesSummary } from "../sales/summary";
import { listOrders } from "../sales/orders";

// THE WIDGET LIBRARY, as data. A dashboard is a short list of PANELS, each one of four kinds the
// screen (widgets/dashboard.tsx) knows how to draw:
//
//   kpi     a few headline numbers, each with its change on the period before
//   chart   bars (columns for months, rows for rankings), with an optional estimate
//   table   columns and rows
//   status  a list of things in progress (a draft, imports, reports)
//
// The model chooses WHICH panels and in what order (that is the generative part). The server decides
// everything that matters for safety: which data sources exist (SOURCES below, a fixed list, never
// SQL or HTML from the model), which kinds each source may be shown as, how many rows, and that
// every figure is read from the signed-in company's own data in one tenant-scoped transaction.

export const MAX_PANELS = 6;
export const KINDS = ["kpi", "chart", "table", "status"] as const;
export type Kind = (typeof KINDS)[number];

export type CellFormat = "text" | "money" | "number";
export type PanelData =
  | { kind: "kpi"; title: string; items: { label: string; value: number; format: "money" | "number"; previous?: number; change_pct?: number }[]; note?: string }
  | { kind: "chart"; title: string; orientation: "columns" | "rows"; format: "money" | "number"; series: { label: string; value: number; estimate?: boolean }[]; note?: string }
  | { kind: "table"; title: string; columns: string[]; formats: CellFormat[]; rows: (string | number)[][]; note?: string }
  | { kind: "status"; title: string; items: { title: string; detail: string; state: "done" | "working" | "waiting" | "failed" | "info"; progress?: number }[]; empty?: string; note?: string };

export const panelSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("kpi"), title: z.string(), items: z.array(z.object({ label: z.string(), value: z.number(), format: z.enum(["money", "number"]), previous: z.number().optional(), change_pct: z.number().optional() })), note: z.string().optional() }),
  z.object({ kind: z.literal("chart"), title: z.string(), orientation: z.enum(["columns", "rows"]), format: z.enum(["money", "number"]), series: z.array(z.object({ label: z.string(), value: z.number(), estimate: z.boolean().optional() })), note: z.string().optional() }),
  z.object({ kind: z.literal("table"), title: z.string(), columns: z.array(z.string()), formats: z.array(z.enum(["text", "money", "number"])), rows: z.array(z.array(z.union([z.string(), z.number()]))), note: z.string().optional() }),
  z.object({ kind: z.literal("status"), title: z.string(), items: z.array(z.object({ title: z.string(), detail: z.string(), state: z.enum(["done", "working", "waiting", "failed", "info"]), progress: z.number().optional() })), empty: z.string().optional(), note: z.string().optional() }),
]);

// What a source needs to load: the open transaction, the company, the period (and the one before it),
// the person's draft (it lives in a Durable Object, read before the transaction), the clock and a row limit.
export interface Context {
  client: Client;
  orgId: string;
  userId: string;
  period: Period;
  draft: Draft | null;
  today: Date;
  limit: number;
}

interface Source {
  // The kind it is shown as when the model does not say; and every kind it may be shown as.
  default: Kind;
  kinds: readonly Kind[];
  // For the tool's description: what it answers.
  answers: string;
  load: (context: Context, kind: Kind) => Promise<PanelData>;
}

const pct = (now: number, before: number) => (before > 0 ? Math.round(((now - before) / before) * 1000) / 10 : undefined);

async function periodTotals(c: Context, period: Period) {
  const month = await salesSummary(c.client, c.orgId, "month", { from: period.from, to: period.to, limit: 120 });
  // Active customers: customers with at least one order in the period.
  const customers = await salesSummary(c.client, c.orgId, "customer", { from: period.from, to: period.to, limit: 1000 });
  return { orders: month.total.orders, revenue: month.total.revenue, customers: customers.rows.length };
}

export const SOURCES = {
  revenue_kpis: {
    default: "kpi",
    kinds: ["kpi"],
    answers: "Headline numbers for the period: revenue, orders, average order and active customers, each compared with the period before.",
    async load(c) {
      const now = await periodTotals(c, c.period);
      const before = previousPeriod(c.period);
      const was = before ? await periodTotals(c, before) : undefined;
      const avg = (t: { orders: number; revenue: number }) => (t.orders > 0 ? Math.round((t.revenue / t.orders) * 100) / 100 : 0);
      const item = (label: string, value: number, format: "money" | "number", previous?: number) => ({ label, value, format, ...(previous !== undefined ? { previous, ...(pct(value, previous) !== undefined ? { change_pct: pct(value, previous) } : {}) } : {}) });
      return {
        kind: "kpi" as const,
        title: `Headlines for ${c.period.label}`,
        items: [
          item("Revenue", now.revenue, "money", was?.revenue),
          item("Orders", now.orders, "number", was?.orders),
          item("Average order", avg(now), "money", was ? avg(was) : undefined),
          item("Active customers", now.customers, "number", was?.customers),
        ],
        ...(was ? { note: "Change is against the period of the same length just before." } : {}),
      };
    },
  },

  monthly_trend: {
    default: "chart",
    kinds: ["chart", "table"],
    answers: "Revenue for each month in the period, oldest first.",
    async load(c, kind) {
      const s = await salesSummary(c.client, c.orgId, "month", { from: c.period.from, to: c.period.to, limit: 24 });
      if (kind === "table") return { kind: "table" as const, title: `Sales by month, ${c.period.label}`, columns: ["Month", "Orders", "Revenue"], formats: ["text", "number", "money"] as CellFormat[], rows: s.rows.map((r) => [String(r.month), Number(r.orders), Number(r.revenue)]) };
      return { kind: "chart" as const, title: `Revenue by month, ${c.period.label}`, orientation: "columns" as const, format: "money" as const, series: s.rows.map((r) => ({ label: String(r.month), value: Number(r.revenue) })), ...(s.truncated ? { note: "Only the latest 24 months are shown." } : {}) };
    },
  },

  forecast: {
    default: "chart",
    kinds: ["chart"],
    answers: "A rough forecast of the next three months' revenue: a straight-line trend through the last six complete months. Always shown as an estimate. Ignores the period.",
    load: (c) => forecastPanel(c.client, c.orgId, c.today),
  },

  top_customers: {
    default: "table",
    kinds: ["table", "chart"],
    answers: "The best customers by revenue in the period.",
    async load(c, kind) {
      const s = await salesSummary(c.client, c.orgId, "customer", { from: c.period.from, to: c.period.to, limit: c.limit });
      const title = `Best customers, ${c.period.label}`;
      if (kind === "chart") return { kind: "chart" as const, title, orientation: "rows" as const, format: "money" as const, series: s.rows.map((r) => ({ label: String(r.customer), value: Number(r.revenue) })) };
      return { kind: "table" as const, title, columns: ["Customer", "City", "Orders", "Revenue"], formats: ["text", "text", "number", "money"] as CellFormat[], rows: s.rows.map((r) => [String(r.customer), String(r.city), Number(r.orders), Number(r.revenue)]), ...(s.truncated ? { note: `Top ${c.limit} shown.` } : {}) };
    },
  },

  top_products: {
    default: "table",
    kinds: ["table", "chart"],
    answers: "The best-selling products by revenue in the period.",
    async load(c, kind) {
      const s = await salesSummary(c.client, c.orgId, "product", { from: c.period.from, to: c.period.to, limit: c.limit });
      const title = `Best sellers, ${c.period.label}`;
      if (kind === "chart") return { kind: "chart" as const, title, orientation: "rows" as const, format: "money" as const, series: s.rows.map((r) => ({ label: String(r.product), value: Number(r.revenue) })) };
      return { kind: "table" as const, title, columns: ["Product", "Category", "Units", "Revenue"], formats: ["text", "text", "number", "money"] as CellFormat[], rows: s.rows.map((r) => [String(r.product), String(r.category), Number(r.units), Number(r.revenue)]), ...(s.truncated ? { note: `Top ${c.limit} shown.` } : {}) };
    },
  },

  recent_orders: {
    default: "table",
    kinds: ["table"],
    answers: "The newest orders (ignores the period).",
    async load(c) {
      const page = await listOrders(c.client, c.orgId, { limit: c.limit, userId: c.userId });
      return { kind: "table" as const, title: "Newest orders", columns: ["Order", "Date", "Customer", "Units", "Total"], formats: ["text", "text", "text", "number", "money"] as CellFormat[], rows: page.orders.map((o) => [`#${o.order_id}`, o.order_date, o.customer, o.units, o.total]) };
    },
  },

  my_draft: {
    default: "status",
    kinds: ["status"],
    answers: "The signed-in person's draft order, if they are building one.",
    async load(c) {
      const d = c.draft;
      if (!d) return { kind: "status" as const, title: "Your draft order", items: [], empty: "You have no draft order." };
      const units = d.items.reduce((sum, i) => sum + i.quantity, 0);
      return {
        kind: "status" as const,
        title: "Your draft order",
        items: [{ title: d.customer_name ? `Draft for ${d.customer_name}` : "Draft with no customer yet", detail: `${d.items.length} line(s), ${units} unit(s). Untouched drafts are cleared ${d.expires_at.slice(0, 10)}.`, state: "waiting" as const }],
      };
    },
  },

  recent_imports: {
    default: "status",
    kinds: ["status"],
    answers: "The signed-in person's most recent CSV imports and how far each got.",
    async load(c) {
      const { rows } = await c.client.query<{ import_id: string; total_rows: number; refused_reason: string | null; done: number; failed: number }>(
        `SELECT i.import_id, i.total_rows, i.refused_reason,
                count(r.*) FILTER (WHERE r.outcome = 'done')::int AS done,
                count(r.*) FILTER (WHERE r.outcome = 'failed')::int AS failed
           FROM imports i LEFT JOIN import_rows r ON r.org_id = i.org_id AND r.import_id = i.import_id
          WHERE i.org_id = $1 AND i.user_id = $2
          GROUP BY i.import_id, i.total_rows, i.refused_reason, i.created_at
          ORDER BY i.created_at DESC LIMIT $3`,
        [c.orgId, c.userId, c.limit],
      );
      return {
        kind: "status" as const,
        title: "Recent imports",
        empty: "You have not imported anything.",
        items: rows.map((r) => {
          const finished = r.refused_reason !== null || r.done + r.failed >= r.total_rows;
          return {
            title: `Import ${r.import_id.slice(0, 8)}`,
            detail: r.refused_reason ?? `${r.done} of ${r.total_rows} rows saved${r.failed ? `, ${r.failed} failed` : ""}.`,
            state: r.refused_reason ? ("failed" as const) : !finished ? ("working" as const) : r.failed > 0 ? ("info" as const) : ("done" as const),
            ...(finished ? {} : { progress: r.total_rows > 0 ? Math.round(((r.done + r.failed) / r.total_rows) * 100) : 0 }),
          };
        }),
      };
    },
  },

  recent_reports: {
    default: "status",
    kinds: ["status"],
    answers: "The company's most recent sales report runs and their progress.",
    async load(c) {
      const { rows } = await c.client.query<{ status: string; current_step: string; period_from: string; period_to: string; reason: string | null; steps_done: number; steps_total: number }>(
        `SELECT status, current_step, to_char(period_from, 'YYYY-MM-DD') AS period_from, to_char(period_to, 'YYYY-MM-DD') AS period_to, reason, steps_done, steps_total
           FROM reports WHERE org_id = $1 ORDER BY created_at DESC LIMIT $2`,
        [c.orgId, c.limit],
      );
      const state = (s: string) => (s === "running" ? "working" : s === "published" ? "done" : s === "awaiting_approval" || s === "awaiting_confirmation" ? "waiting" : s === "cancelled" ? "info" : "failed");
      return {
        kind: "status" as const,
        title: "Recent sales reports",
        empty: "No sales report has been started.",
        items: rows.map((r) => ({
          title: `Report ${r.period_from} to ${r.period_to}`,
          detail: r.reason ?? r.current_step,
          state: state(r.status) as "done" | "working" | "waiting" | "failed" | "info",
          ...(r.status === "running" && r.steps_total > 0 ? { progress: Math.round((r.steps_done / r.steps_total) * 100) } : {}),
        })),
      };
    },
  },

  recent_events: {
    default: "table",
    kinds: ["table"],
    answers: "What happened lately: new orders and sales thresholds reached (ignores the period).",
    async load(c) {
      const { rows } = await c.client.query<{ name: string; data: Record<string, unknown>; at: string }>(
        `SELECT name, data, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS at FROM event_outbox WHERE org_id = $1 ORDER BY seq DESC LIMIT $2`,
        [c.orgId, c.limit],
      );
      return {
        kind: "table" as const,
        title: "What happened lately",
        columns: ["When (UTC)", "Event", "Detail"],
        formats: ["text", "text", "text"] as CellFormat[],
        rows: rows.map((r) => [
          r.at,
          r.name,
          r.name === "order.created" ? `Order ${r.data.order_id} for ${r.data.customer}, $${Number(r.data.total).toFixed(2)}` : `${r.data.month} reached $${Number(r.data.total).toFixed(2)} (threshold $${Number(r.data.threshold).toFixed(2)})`,
        ]),
      };
    },
  },
} satisfies Record<string, Source>;

export type SourceId = keyof typeof SOURCES;
export const SOURCE_IDS = Object.keys(SOURCES) as [SourceId, ...SourceId[]];

// A panel the model asked for: a source, and optionally how to show it and how many rows.
export interface PanelRequest {
  source: SourceId;
  kind?: Kind;
  limit?: number;
}

// Why a request cannot be shown, or the kind it will be shown as.
export function resolveKind(request: PanelRequest): { ok: true; kind: Kind } | { ok: false; problem: string } {
  const source = SOURCES[request.source] as Source;
  const kind = request.kind ?? source.default;
  if (!source.kinds.includes(kind)) {
    return { ok: false, problem: `${request.source} can be shown as ${source.kinds.join(" or ")}, not ${kind}.` };
  }
  return { ok: true, kind };
}

export function loadPanel(request: PanelRequest, kind: Kind, context: Context): Promise<PanelData> {
  return (SOURCES[request.source] as Source).load({ ...context, limit: request.limit ?? 5 }, kind);
}

export const SOURCE_GUIDE = (Object.entries(SOURCES) as [SourceId, Source][])
  .map(([id, s]) => `- ${id} (${s.kinds.join(" or ")}${s.kinds.length > 1 ? `, default ${s.default}` : ""}): ${s.answers}`)
  .join("\n");
