import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withDatabaseErrors } from "../db";
import { sendConfirmation, unknownTask } from "../tasks/tasks";
import { toolError } from "../tool-errors";

// The fallback for the task's input_required question, for clients without Tasks: the person who
// started a report over more than a year says whether to go on. In a Tasks client the same answer
// travels through tasks/update. Both end in the same event to the waiting Workflow run.
const inputSchema = z
  .object({
    run_id: z
      .string()
      .trim()
      .regex(/^[0-9a-f-]{36}$/, "run_id is the id generate_sales_report or start_sales_report returned.")
      .describe("The report run waiting for confirmation (get_report_status shows awaiting_confirmation)."),
    confirm: z.boolean().describe("true to run the report, false to cancel it. Ask the user first: it covers more than a year of orders."),
  })
  .strict();

export function registerConfirmReportTool(server: McpServer): void {
  server.registerTool(
    "confirm_report",
    {
      title: "Confirm or cancel a very large report",
      description: `Answer the question a report over more than a year (13 months) asks before it runs: confirm true runs it, false cancels it. Only the person who started the report can answer. Ask the user plainly first, giving the period, then call this. Use it only when get_report_status says awaiting_confirmation. The run re-checks that the person is still a member of the company before it goes on.`,
      inputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withDatabaseErrors("send the confirmation", async (args, _caller, ctx) => {
      let sent: boolean;
      try {
        sent = await sendConfirmation(ctx, args.run_id, args.confirm);
      } catch (error) {
        if (error === undefined || (error as Error).message !== unknownTask().message) throw error;
        return toolError("No report run of yours with that run_id. Call get_report_status with no run_id to list recent runs. Only the person who started a report can confirm it.");
      }
      if (!sent) return toolError("That report is not waiting for a confirmation. Call get_report_status to see where it is.");
      return {
        content: [{ type: "text" as const, text: args.confirm ? "Confirmed. The report is running; check get_report_status." : "Declined. The report will be cancelled; check get_report_status." }],
        structuredContent: { run_id: args.run_id, confirm: args.confirm },
      };
    }),
  );
}
