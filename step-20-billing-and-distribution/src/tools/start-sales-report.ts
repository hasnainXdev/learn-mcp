import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withDatabaseErrors } from "../db";
import { confirmCostShare } from "../billing/elicitation";
import { monthlyLimit } from "../billing/usage";
import { monthPages, periodProblem } from "../reports/period";
import { startReportRun } from "../reports/start";
import { today } from "../sales/order-check";
import { confirmationInput, confirmationOutput } from "../security/confirm";
import { dateSchema } from "../sales/filters";

// Starts a Workflow run and returns AT ONCE with its id. The report itself is built later, in
// steps, by SalesReportWorkflow (src/reports/). The company and person come from the verified
// token and travel with the run as its tenant envelope; nothing in the input can name them.
const inputSchema = z
  .object({
    from: dateSchema.describe("First day of the report, as YYYY-MM-DD, for example 2026-01-01."),
    to: dateSchema.describe("Last day of the report, as YYYY-MM-DD, for example 2026-12-31. Not in the future. At most 13 calendar months after from."),
    ...confirmationInput,
  })
  .strict();

const outputSchema = z.object({
  run_id: z.string().optional().describe("Give this to get_report_status to follow the run, and to approve_report to approve it."),
  status: z.literal("started").optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  months: z.number().optional().describe("How many months the run reads, one step each."),
  ...confirmationOutput,
});

export function registerStartSalesReportTool(server: McpServer): void {
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a sales report",
      description: `Start building a sales report for the signed-in user's company over a period (from and to, as YYYY-MM-DD; for a year-end report use 2026-01-01 and 2026-12-31). The report takes a while, so this only STARTS it and returns a run_id straight away. It then runs as a durable background job: it reads one month at a time, adds up the totals by month, product and customer, saves the report, and then waits for a company admin's approval before it is published. Next, call get_report_status with the run_id and keep checking until it says awaiting_approval (the report is ready to read) or a final status. An admin then publishes it with approve_report. Do not start the same report twice to be safe: each call starts a new run. Counts as one of the 20 write calls per minute. It also uses one tool call of the company's monthly allowance for each month it reads; when that is a large share, the first call only answers with a confirmation request.`,
      inputSchema,
      outputSchema,
      // It records a run and starts it; it changes nothing that exists, and a second call starts another run.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    withDatabaseErrors(
      "start the report",
      async (args, caller, ctx) => {
        let runId_: string | undefined;
        if (!periodProblem(args.from, args.to, today())) {
          const months = monthPages(args.from, args.to).length;
          const gate = await confirmCostShare(args, ctx, { tool: "start_sales_report", estimatedCalls: months, limit: await monthlyLimit(ctx), detail: `This builds a sales report from ${args.from} to ${args.to}.` });
          if (gate && !gate.ok) return gate.reply;
          runId_ = gate?.once;
        }
        const started = await startReportRun(ctx, caller, args.from, args.to, runId_);
        if (!started.ok) return started.error;
        const { runId, months } = started;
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
