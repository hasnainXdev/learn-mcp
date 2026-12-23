import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, withDatabaseErrors } from "../db";
import { dateSchema } from "../sales/filters";
import { textTable } from "../sales/format";
import { GROUP_BY, hasSalesData, salesSummary } from "../sales/summary";
import { toolError } from "../tool-errors";
import { SALES_CHART_URI } from "../widgets/uris";

const inputSchema = z.object({
  group_by: z.enum(GROUP_BY).describe("What to total by: month (revenue per month, oldest first), product (best sellers first) or customer (best customers first)."),
  from_date: dateSchema.optional().describe("First day to include, as YYYY-MM-DD. Leave it out for no start limit."),
  to_date: dateSchema.optional().describe("Last day to include, as YYYY-MM-DD. Leave it out for no end limit."),
  limit: z
    .number()
    .int("limit must be a whole number from 1 to 50.")
    .min(1, "limit is too small. Use a whole number from 1 to 50.")
    .max(50, "limit is too large. Use a whole number from 1 to 50.")
    .default(12)
    .describe("How many groups to show, 1 to 50. Defaults to 12 (a year of months). For months it keeps the most recent ones."),
});

const cell = z.union([z.string(), z.number(), z.null()]);

const outputSchema = z.object({
  group_by: z.enum(GROUP_BY),
  columns: z.array(z.string()).describe("The columns of each row, in order."),
  rows: z.array(z.record(z.string(), cell)).describe("One object per group. Amounts are in US dollars."),
  row_count: z.number(),
  truncated: z.boolean().describe("True when more groups matched than limit lets this answer show. The grand total below still covers all of them."),
  total: z
    .object({
      orders: z.number().describe("Orders in the whole period, not only in the rows shown."),
      revenue: z.number().describe("Revenue in the whole period in US dollars, not only in the rows shown."),
    })
    .describe("The grand total for the whole period."),
  filters: z.object({ from_date: z.string().optional(), to_date: z.string().optional(), limit: z.number() }),
});

export function registerGetSalesSummaryTool(server: McpServer): void {
  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Sales totals by month, product or customer",
      description: `Total the signed-in user's company's sales by month, by product or by customer, with the grand total for the period, in US dollars. Use it for "how are sales trending", "revenue by month", "what are our best sellers", "who are our top customers" and "how much did we sell in total this year". group_by chooses the grouping; from_date and to_date (YYYY-MM-DD) limit the period; limit says how many groups to show (default 12, at most 50).

In a chat that can draw screens this opens a SALES CHART (bars by month, product or customer, with buttons to switch the grouping), so a trend or ranking question is best answered with it and a one-sentence takeaway rather than a repeated table. In one that cannot, the text table is the answer.

The totals are exact, from fixed queries: report them as returned and never estimate. total covers the whole period even when the rows shown are cut to limit (truncated tells you). The same figures come from answer_business_question (monthly_revenue, top_products, best_customers); this tool adds the grand total and keeps the answer short. To see individual orders use list_orders. For a full monthly review (trend, drivers, unusual orders, recommendations) follow the monthly-sales-review skill, which uses this tool several times. This tool only reads and changes nothing.`,
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      // Hosts that draw MCP Apps show this screen; the rest ignore it and use the text.
      _meta: { ui: { resourceUri: SALES_CHART_URI } },
    },
    withDatabaseErrors("total the sales", async (args, { orgId }, ctx) => {
      if (args.from_date && args.to_date && args.from_date > args.to_date) {
        return toolError(`from_date (${args.from_date}) is after to_date (${args.to_date}). Swap them, or leave one out.`);
      }

      const { summary, hasData } = await forTenant(ctx, async (client) => {
        const summary = await salesSummary(client, orgId, args.group_by, { from: args.from_date, to: args.to_date, limit: args.limit });
        const hasData = summary.rows.length > 0 || (await hasSalesData(client, orgId));
        return { summary, hasData };
      });

      const period = args.from_date || args.to_date ? ` for ${args.from_date ?? "the start"} to ${args.to_date ?? "the end"}` : "";
      const header = `Sales by ${args.group_by}${period} (US dollars)`;
      let message: string;
      if (summary.rows.length === 0) {
        message = `${header}\n${hasData ? "No sales matched. Try a wider period." : "Your company has no sales data loaded yet, so there is nothing to report."}`;
      } else {
        const cut = summary.truncated
          ? args.group_by === "month"
            ? `\nOnly the most recent ${args.limit} months are shown; raise limit or narrow the dates to see others.`
            : `\nOnly the top ${args.limit} are shown; raise limit to see more.`
          : "";
        message = `${header}\n${textTable(summary.columns, summary.rows)}${cut}\nTotal for the whole period: ${summary.total.orders} orders, ${summary.total.revenue.toFixed(2)} revenue.`;
      }

      return {
        content: [{ type: "text" as const, text: message }],
        structuredContent: {
          group_by: args.group_by,
          columns: summary.columns,
          rows: summary.rows,
          row_count: summary.rows.length,
          truncated: summary.truncated,
          total: summary.total,
          filters: {
            ...(args.from_date ? { from_date: args.from_date } : {}),
            ...(args.to_date ? { to_date: args.to_date } : {}),
            limit: args.limit,
          },
        },
      };
    }),
  );
}
