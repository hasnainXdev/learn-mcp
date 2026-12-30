import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { TASK_STATUS_URI } from "../widgets/uris";
import { reportStatusHandler, reportStatusInput, reportStatusOutput } from "./get-report-status";

// Draws a report run as a screen: a progress bar while it runs, then the finished report. It
// answers exactly like get_report_status (the screen keeps itself up to date by calling that
// tool through the host), so a chat that cannot draw screens just gets the same words.
export function registerShowReportTaskTool(server: McpServer): void {
  registerAppTool(
    server,
    "show_report_task",
    {
      title: "Show a report task's progress",
      description: `Show a sales report run as a TASK STATUS screen: a progress bar while it builds, a confirmation notice if it waits for the user, and then the report's totals, best month and top products and customers. Give the run_id (or task id) from generate_sales_report or start_sales_report. The screen refreshes by itself. Changes nothing. In a chat that cannot draw screens it returns the same text as get_report_status.`,
      inputSchema: reportStatusInput,
      outputSchema: reportStatusOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: TASK_STATUS_URI } },
    },
    reportStatusHandler,
  );
}
