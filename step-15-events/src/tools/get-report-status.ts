import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, withDatabaseErrors } from "../db";
import { logFailure } from "../log";
import { reportSchema, type Report } from "../reports/report";
import { toolError } from "../tool-errors";

const RECENT = 5;
const SHOWN = 5;

export const reportStatusInput = z
  .object({
    run_id: z
      .string()
      .trim()
      .regex(/^[0-9a-f-]{36}$/, "run_id is the id start_sales_report returned, for example 3f2b8c1e-1c52-4d3a-9b53-0c6f1f2a7e11.")
      .optional()
      .describe("The run to check, as returned by start_sales_report. Leave it out to list your company's most recent runs."),
  })
  .strict();

const runSchema = z.object({
  run_id: z.string(),
  status: z.enum(["running", "awaiting_confirmation", "awaiting_approval", "published", "refused", "expired", "failed", "cancelled"]),
  current_step: z.string().describe("What the run is doing now, for example 'reading 2026-03' or 'waiting for approval'."),
  period: z.object({ from: z.string(), to: z.string() }),
  started_by_you: z.boolean(),
  finished: z.boolean().describe("True when the run has reached a final status (published, refused, expired, failed or cancelled). Keep checking until it is true or the status is awaiting_approval or awaiting_confirmation."),
  progress: z.object({ done: z.number(), total: z.number() }).describe("Months read so far, and months in all."),
  reason: z.string().optional().describe("Why a run was refused, expired or failed."),
  workflow: z.string().optional().describe("Cloudflare's own state for the run, for example running, waiting or errored."),
  summary: z
    .object({
      total: reportSchema.shape.total,
      best_month: z.string().optional(),
      top_products: reportSchema.shape.top_products,
      top_customers: reportSchema.shape.top_customers,
      by_month: reportSchema.shape.by_month,
    })
    .optional()
    .describe("A short summary of the finished report, present once the run has saved it."),
});
export const reportStatusOutput = z.object({ run: runSchema.optional(), recent: z.array(runSchema.omit({ summary: true })).optional() });

interface Row {
  run_id: string;
  user_id: string;
  status: z.infer<typeof runSchema>["status"];
  current_step: string;
  period_from: string;
  period_to: string;
  reason: string | null;
  report: Report | null;
  steps_done: number;
  steps_total: number;
}

const SELECT = `SELECT run_id, user_id, status, current_step, to_char(period_from, 'YYYY-MM-DD') AS period_from, to_char(period_to, 'YYYY-MM-DD') AS period_to, reason, report, steps_done, steps_total
                  FROM reports WHERE org_id = $1`;

const FINAL = new Set(["published", "refused", "expired", "failed", "cancelled"]);

function describe(row: Row, userId: string) {
  return {
    run_id: row.run_id,
    status: row.status,
    current_step: row.current_step,
    period: { from: row.period_from, to: row.period_to },
    started_by_you: row.user_id === userId,
    finished: FINAL.has(row.status),
    progress: { done: row.steps_done, total: row.steps_total },
    ...(row.reason ? { reason: row.reason } : {}),
  };
}

// Shared with show_report_task, which draws the same answer as a screen.
export const reportStatusHandler = withDatabaseErrors(
  "read the report status",
  async (args: z.infer<typeof reportStatusInput>, caller, ctx) => {
  const found = await forTenant(ctx, async (client) => {
    if (args.run_id === undefined) {
      return (await client.query<Row>(`${SELECT} ORDER BY created_at DESC LIMIT ${RECENT}`, [caller.orgId])).rows;
    }
    return (await client.query<Row>(`${SELECT} AND run_id = $2`, [caller.orgId, args.run_id])).rows;
  });

  if (args.run_id === undefined) {
    const recent = found.map((row) => describe(row, caller.userId));
    const text =
      recent.length === 0
        ? "Your company has no report runs. Use start_sales_report."
        : `The ${recent.length} most recent report run(s) of your company, newest first:\n${recent.map((r) => `- ${r.run_id}: ${r.period.from} to ${r.period.to}, ${r.status} (${r.current_step})`).join("\n")}`;
    return { content: [{ type: "text" as const, text }], structuredContent: { recent } };
  }

  const row = found[0];
  // Row-level security hides other companies' rows, so another company's run_id is the same as no run.
  if (!row) return toolError("No report run with that run_id in your company. Call get_report_status with no run_id to list recent runs.");

  // Cloudflare's own view of the run: it shows an "errored" run the row may not say yet. It only
  // supplements the row, so a failure to ask is not an error.
  let workflow: string | undefined;
  try {
    workflow = (await (await env.SALES_REPORT.get(row.run_id)).status()).status;
  } catch (error) {
    logFailure("workflow: could not read the run's state", error);
  }

  const run: z.infer<typeof runSchema> = { ...describe(row, caller.userId), ...(workflow ? { workflow } : {}) };
  if (row.report) {
    const best = [...row.report.by_month].sort((a, b) => b.revenue - a.revenue)[0];
    run.summary = {
      total: row.report.total,
      ...(best ? { best_month: best.month } : {}),
      top_products: row.report.top_products.slice(0, SHOWN),
      top_customers: row.report.top_customers.slice(0, SHOWN),
      by_month: row.report.by_month,
    };
  }

  const lines = [
    `Report run ${run.run_id} (${run.period.from} to ${run.period.to}): ${run.status}, ${run.current_step}.${run.reason ? ` Reason: ${run.reason}` : ""}${
      run.status === "running" ? " Still running: check again in a few seconds." : run.status === "awaiting_confirmation" ? " It covers more than a year: ask the user, then answer with confirm_report." : run.status === "awaiting_approval" ? " The report is ready; a company admin can publish it with approve_report." : ""
    }`,
  ];
  if (run.summary) {
    const s = run.summary;
    lines.push(`Total: ${s.total.orders} orders, $${s.total.revenue.toFixed(2)}.${s.best_month ? ` Best month: ${s.best_month}.` : ""}`);
    lines.push(`Top products: ${s.top_products.map((p) => `${p.product} ($${p.revenue.toFixed(2)})`).join("; ")}.`);
    lines.push(`Top customers: ${s.top_customers.map((c) => `${c.customer} ($${c.revenue.toFixed(2)})`).join("; ")}.`);
    lines.push(`By month: ${s.by_month.map((m) => `${m.month} $${m.revenue.toFixed(2)}`).join("; ")}.`);
  }
  return { content: [{ type: "text" as const, text: lines.join("\n") }], structuredContent: { run } };
},
);

export function registerGetReportStatusTool(server: McpServer): void {
  server.registerTool(
    "get_report_status",
    {
      title: "Check a sales report run",
      description: `Report on a sales report run of the signed-in user's company: its status (running, awaiting_confirmation, awaiting_approval, published, refused, expired, failed or cancelled), the step it is on, and, once the report is built, a short summary (totals, the best month, top ${SHOWN} products and customers, sales by month). Give the run_id from start_sales_report; with none, it lists the company's ${RECENT} most recent runs. While status is running, wait a few seconds and call this again. awaiting_confirmation means the report covers more than a year and its starter must answer with confirm_report. awaiting_approval means the report is ready to read and a company admin can publish it with approve_report. refused, expired, failed and cancelled are final: read the reason, and start a new report if the user still wants one. Runs of other companies are "not found". Reading it changes nothing.`,
      inputSchema: reportStatusInput,
      outputSchema: reportStatusOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    reportStatusHandler,
  );
}
