import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, withDatabaseErrors } from "../db";
import { APPROVAL_EVENT } from "../reports/params";
import { checkWriteLimit } from "../state/user-object";
import { confirmationInput, confirmationOutput, requireConfirmation } from "../security/confirm";
import { forbidden, toolError } from "../tool-errors";
import { inSpan } from "../observability";

const inputSchema = z
  .object({
    run_id: z
      .string()
      .trim()
      .regex(/^[0-9a-f-]{36}$/, "run_id is the id start_sales_report returned, for example 3f2b8c1e-1c52-4d3a-9b53-0c6f1f2a7e11.")
      .describe("The report run to approve, as returned by start_sales_report. It must be awaiting_approval."),
    ...confirmationInput,
  })
  .strict();

const outputSchema = z.object({ run_id: z.string().optional(), approved: z.literal(true).optional(), note: z.string().optional(), ...confirmationOutput });

export function registerApproveReportTool(server: McpServer): void {
  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report",
      description: `Approve a sales report run so it is published. Only company admins may use it: a member gets a Forbidden (403) error and should ask an admin. The run must be awaiting_approval (check with get_report_status first, and read the report to the user before approving it). Publishing is irreversible, so the first call only returns a summary and a confirmation_token (or asks the user to type PUBLISH in a client with forms): show the summary to the user and only if they say yes call again with the same run_id and the confirmation_token. This sends the approval to the waiting Workflow run; the run then re-checks that the approver is still an admin and that the person who started the report is still a member, and publishes. So after this call, check get_report_status once more: it says published, or refused with the reason. Approving a report that is already published changes nothing.`,
      inputSchema,
      outputSchema,
      // It publishes a report; nothing is deleted, and approving twice leaves the same result.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withDatabaseErrors("approve the report", async (args, caller, ctx) => {
      if (caller.role !== "admin") {
        return forbidden("only company admins can approve a sales report. You are a member of this company. Ask an admin.");
      }
      // Publishing is irreversible, so a person confirms first (src/security/confirm.ts); the first
      // call changes nothing and does not count as a write.
      const gate = await requireConfirmation(args, ctx, {
        tool: "approve_report",
        summary: `This will publish sales report run ${args.run_id} for your company. Once published it cannot be taken back by this server.`,
        word: "PUBLISH",
      });
      if (!gate.ok) return gate.reply;
      const limited = await checkWriteLimit(caller);
      if (limited) return limited;

      // The run must belong to the caller's company (row-level security hides every other).
      const row = await forTenant(ctx, async (client) => (await client.query<{ status: string }>("SELECT status FROM reports WHERE org_id = $1 AND run_id = $2", [caller.orgId, args.run_id])).rows[0]);
      if (!row) return toolError("No report run with that run_id in your company. Call get_report_status with no run_id to list recent runs.");
      if (row.status === "published") {
        return { content: [{ type: "text" as const, text: "That report is already published. Nothing changed." }], structuredContent: { run_id: args.run_id, approved: true as const, note: "already published" } };
      }
      if (row.status !== "awaiting_approval") {
        return toolError(
          row.status === "running"
            ? "That report is still being built. Call get_report_status until it says awaiting_approval, then approve it."
            : `That run is ${row.status} and can no longer be approved. Start a new report with start_sales_report if one is still wanted.`,
        );
      }

      // The approver's id comes from the verified token. The run checks it again before it publishes.
      await inSpan("workflow.sendEvent", { "workflow.event": APPROVAL_EVENT }, async () => (await env.SALES_REPORT.get(args.run_id)).sendEvent({ type: APPROVAL_EVENT, payload: { approvedBy: caller.userId } }));
      return {
        content: [{ type: "text" as const, text: `Approval sent for run ${args.run_id}. The run now re-checks the approver and publishes. Call get_report_status to confirm it says published.` }],
        structuredContent: { run_id: args.run_id, approved: true as const, note: "approval sent" },
      };
    }),
  );
}
