import { env } from "cloudflare:workers";
import { forTenant } from "../db";
import type { HasAuthInfo, Identity } from "../identity";
import { today } from "../sales/order-check";
import { checkWriteLimit } from "../state/user-object";
import { tenantEnvelope } from "../tenant";
import { toolError } from "../tool-errors";
import { monthPages, periodProblem } from "./period";
import type { ReportParams } from "./params";
import { inSpan } from "../observability";

// Starting a report, shared by start_sales_report (the plain tool) and generate_sales_report
// (the task). The company and person come from the verified token and travel with the run as
// its tenant envelope; nothing in a tool's input can name them.
export type Started = { ok: true; runId: string; months: number } | { ok: false; error: ReturnType<typeof toolError> };

export async function startReportRun(ctx: HasAuthInfo, caller: Identity, from: string, to: string, confirmedId?: string): Promise<Started> {
  const limited = await checkWriteLimit(caller);
  if (limited) return { ok: false, error: limited };
  const problem = periodProblem(from, to, today());
  if (problem) return { ok: false, error: toolError(`No report was started. ${problem}`) };

  // A confirmed run takes its id from the confirmation, so one confirmation starts one report.
  const runId = confirmedId ?? crypto.randomUUID();
  const months = monthPages(from, to).length;
  // The run is recorded BEFORE it starts, so the Workflow's first step always finds its row.
  const recorded = await forTenant(
    ctx,
    (client) => client.query("INSERT INTO reports (org_id, run_id, user_id, period_from, period_to, steps_total) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING", [caller.orgId, runId, caller.userId, from, to, months]),
    { write: true },
  );
  if (recorded.rowCount === 0) return { ok: false, error: toolError(`This confirmation was already used: report ${runId} was started with it. Follow it with get_report_status.`) };
  const params: ReportParams = { envelope: tenantEnvelope(caller), runId, from, to };
  try {
    await inSpan("workflow.create", { "workflow.name": "sales-report" }, () => env.SALES_REPORT.create({ id: runId, params }));
  } catch {
    await forTenant(
      ctx,
      (client) => client.query("UPDATE reports SET status = 'failed', current_step = 'not started', reason = $3 WHERE org_id = $1 AND run_id = $2", [caller.orgId, runId, "The Workflow could not be started."]),
      { write: true },
    );
    return { ok: false, error: toolError("No report was started: the background job could not be created. Try again in a moment.") };
  }
  return { ok: true, runId, months };
}
