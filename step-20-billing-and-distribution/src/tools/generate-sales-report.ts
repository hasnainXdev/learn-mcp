import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withDatabaseErrors } from "../db";
import { confirmCostShare } from "../billing/elicitation";
import { monthlyLimit } from "../billing/usage";
import { monthPages, periodProblem } from "../reports/period";
import { startReportRun } from "../reports/start";
import { today } from "../sales/order-check";
import { confirmationInput } from "../security/confirm";
import { dateSchema } from "../sales/filters";
import { clientSupportsTasks, POLL_INTERVAL_MS, TASK_TTL_MS } from "../tasks/tasks";

// The sales report as an MCP TASK. A client that declared the Tasks extension gets a task handle
// at once (the handle is the Workflow instance id) and follows it with tasks/get. Any other
// client gets the same run started the plain way, with the run id and the step 13 tools to
// follow it, so nothing is lost where Tasks is not supported yet.
const inputSchema = z
  .object({
    from: dateSchema.describe("First day of the report, as YYYY-MM-DD, for example 2026-01-01."),
    to: dateSchema.describe("Last day of the report, as YYYY-MM-DD, for example 2026-12-31. Not in the future. At most 13 calendar months after from."),
    ...confirmationInput,
  })
  .strict();

export function registerGenerateSalesReportTool(server: McpServer): void {
  server.registerTool(
    "generate_sales_report",
    {
      title: "Generate a sales report (as a task)",
      description: `Build a sales report for the signed-in user's company over a period (from and to, as YYYY-MM-DD). It runs as a long background job, so this returns at once. In a client that supports MCP Tasks, the answer is a TASK: the client follows it by itself, shows its progress, asks the user a question if the report covers more than a year (13 months), and receives the finished report as the task's result. The report then waits for a company admin to publish it with approve_report. In a client WITHOUT Tasks support, this starts the same run and returns a run_id: follow it with get_report_status, answer a "more than a year" question with confirm_report, and publish with approve_report. Do not call this twice for the same report. Counts as one of the 20 write calls per minute.`,
      inputSchema,
      // No outputSchema: the answer is a task handle for one kind of client and a run id for the other.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    withDatabaseErrors(
      "start the report",
      async (args, caller, ctx) => {
        let runId_: string | undefined;
        if (!periodProblem(args.from, args.to, today())) {
          const months = monthPages(args.from, args.to).length;
          const gate = await confirmCostShare(args, ctx, { tool: "generate_sales_report", estimatedCalls: months, limit: await monthlyLimit(ctx), detail: `This builds a sales report from ${args.from} to ${args.to}.` });
          if (gate && !gate.ok) return gate.reply;
          runId_ = gate?.once;
        }
        const started = await startReportRun(ctx, caller, args.from, args.to, runId_);
        if (!started.ok) return started.error;
        const { runId, months } = started;

        if (clientSupportsTasks(ctx)) {
          // The task is already recorded (its row and its Workflow run exist) before this answer is sent.
          return {
            resultType: "task",
            task: {
              taskId: runId,
              status: "working",
              statusMessage: `Report started for ${args.from} to ${args.to} (${months} month(s)).`,
              ttlMs: TASK_TTL_MS,
              pollIntervalMs: POLL_INTERVAL_MS,
            },
            content: [],
          } as never;
        }
        return {
          content: [
            {
              type: "text" as const,
              text: `Report run ${runId} started for ${args.from} to ${args.to} (${months} month(s)). This client does not support MCP Tasks, so follow it with get_report_status (run_id ${runId}) until it says awaiting_approval or a final status. A report over 12 months first waits for confirm_report. An admin publishes it with approve_report.`,
            },
          ],
          structuredContent: { run_id: runId, status: "started", from: args.from, to: args.to, months, tasks_supported: false },
        };
      },
      "Do not call generate_sales_report again yet: the run may have started. Ask the user, or check with get_report_status if you have a run_id.",
    ),
  );
}
