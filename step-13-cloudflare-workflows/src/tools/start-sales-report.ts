import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, withDatabaseErrors } from "../db";
import { periodProblem, monthPages } from "../reports/period";
import type { ReportParams } from "../reports/params";
import { today } from "../sales/order-check";
import { dateSchema } from "../sales/filters";
import { checkWriteLimit } from "../state/user-object";
import { tenantEnvelope } from "../tenant";
import { toolError } from "../tool-errors";

// Starts a Workflow run and returns AT ONCE with its id. The report itself is built later, in
// steps, by SalesReportWorkflow (src/reports/). The company and person come from the verified
// token and travel with the run as its tenant envelope; nothing in the input can name them.
const inputSchema = z
  .object({
    from: dateSchema.describe("First day of the report, as YYYY-MM-DD, for example 2026-01-01."),
    to: dateSchema.describe("Last day of the report, as YYYY-MM-DD, for example 2026-12-31. Not in the future. At most 13 calendar months after from."),
  })
  .strict();

const outputSchema = z.object({
  run_id: z.string().describe("Give this to get_report_status to follow the run, and to approve_report to approve it."),
  status: z.literal("started"),
  from: z.string(),
  to: z.string(),
  months: z.number().describe("How many months the run reads, one step each."),
});

export function registerStartSalesReportTool(server: McpServer): void {
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a sales report",
      description: `Start building a sales report for the signed-in user's company over a period (from and to, as YYYY-MM-DD; for a year-end report use 2026-01-01 and 2026-12-31). The report takes a while, so this only STARTS it and returns a run_id straight away. It then runs as a durable background job: it reads one month at a time, adds up the totals by month, product and customer, saves the report, and then waits for a company admin's approval before it is published. Next, call get_report_status with the run_id and keep checking until it says awaiting_approval (the report is ready to read) or a final status. An admin then publishes it with approve_report. Do not start the same report twice to be safe: each call starts a new run. Counts as one of the 20 write calls per minute.`,
      inputSchema,
      outputSchema,
      // It records a run and starts it; it changes nothing that exists, and a second call starts another run.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    withDatabaseErrors(
      "start the report",
      async (args, caller, ctx) => {
        const limited = await checkWriteLimit(caller);
        if (limited) return limited;
        const problem = periodProblem(args.from, args.to, today());
        if (problem) return toolError(`No report was started. ${problem}`);

        const runId = crypto.randomUUID();
        // The run is recorded BEFORE it starts, so the Workflow's first step always finds its row.
        await forTenant(
          ctx,
          (client) => client.query("INSERT INTO reports (org_id, run_id, user_id, period_from, period_to) VALUES ($1, $2, $3, $4, $5)", [caller.orgId, runId, caller.userId, args.from, args.to]),
          { write: true },
        );
        const params: ReportParams = { envelope: tenantEnvelope(caller), runId, from: args.from, to: args.to };
        try {
          await env.SALES_REPORT.create({ id: runId, params });
        } catch {
          await forTenant(
            ctx,
            (client) =>
              client.query("UPDATE reports SET status = 'failed', current_step = 'not started', reason = $3 WHERE org_id = $1 AND run_id = $2", [caller.orgId, runId, "The Workflow could not be started."]),
            { write: true },
          );
          return toolError("No report was started: the background job could not be created. Try start_sales_report again in a moment.");
        }

        const months = monthPages(args.from, args.to).length;
        return {
          content: [
            {
              type: "text" as const,
              text: `Report run ${runId} started for ${args.from} to ${args.to} (${months} month(s)). It builds in the background. Call get_report_status with this run_id until it says awaiting_approval or a final status.`,
            },
          ],
          structuredContent: { run_id: runId, status: "started" as const, from: args.from, to: args.to, months },
        };
      },
      "Do not call start_sales_report again yet: the run may have started. Ask the user, or check with get_report_status if you have a run_id.",
    ),
  );
}
