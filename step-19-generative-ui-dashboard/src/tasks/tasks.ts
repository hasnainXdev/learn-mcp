import { env } from "cloudflare:workers";
import { CLIENT_CAPABILITIES_META_KEY, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { forTenant } from "../db";
import { getIdentity, type HasAuthInfo, type Identity } from "../identity";
import { logFailure } from "../log";
import { CONFIRM_EVENT } from "../reports/params";
import { reportSchema, type Report } from "../reports/report";
import { cancelRun } from "../reports/store";
import { tenantEnvelope } from "../tenant";
import { inSpan } from "../observability";

// The MCP Tasks extension on top of the step 13 Workflow.
//
// A task is a report run: its handle (taskId) IS the run id, which is also the Workflow instance
// id. No task state is kept in the Worker, so any copy of the Worker can answer for any task:
// the state is read from the reports row (Neon, under row-level security) every time.
//
// Every lookup is by company. A task id from another company, or one that does not exist,
// gives the SAME answer ("Unknown task"), so a guessed id reveals nothing.

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
export const POLL_INTERVAL_MS = 2000;
// How long the server promises to keep answering for a task: 7 days, the longest a run can wait.
export const TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const CONFIRM_KEY = "confirm";

// "Never return a task to a client that did not declare support" (the extension's rule). The
// client declares it in every request's capabilities. Read defensively: the shape comes from the wire.
export function clientSupportsTasks(ctx: { mcpReq?: { envelope?: unknown } }): boolean {
  const envelope = ctx.mcpReq?.envelope as Record<string, unknown> | undefined;
  const caps = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { extensions?: Record<string, unknown> } | undefined;
  return caps?.extensions !== undefined && TASKS_EXTENSION in caps.extensions;
}

export const unknownTask = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Unknown task.");

interface RunRow {
  run_id: string;
  user_id: string;
  status: string;
  current_step: string;
  steps_done: number;
  steps_total: number;
  reason: string | null;
  report: Report | null;
  period_from: string;
  period_to: string;
  created_at: string;
  updated_at: string;
}

const SELECT = `SELECT run_id, user_id, status, current_step, steps_done, steps_total, reason, report,
                       to_char(period_from, 'YYYY-MM-DD') AS period_from, to_char(period_to, 'YYYY-MM-DD') AS period_to,
                       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
                       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
                  FROM reports WHERE org_id = $1 AND run_id = $2`;

// The run behind a task, for THIS company, or undefined. Row-level security hides every other
// company's rows, and the query names the company too.
export async function loadRun(ctx: HasAuthInfo, caller: Identity, taskId: string): Promise<RunRow | undefined> {
  return forTenant(ctx, async (client) => (await client.query<RunRow>(SELECT, [caller.orgId, taskId])).rows[0]);
}

// What the extension calls the task's result: what the original tool call would have returned.
function resultOf(row: RunRow) {
  const report = reportSchema.parse(row.report);
  const best = [...report.by_month].sort((a, b) => b.revenue - a.revenue)[0];
  const published = row.status === "published";
  const text = [
    `Sales report ${row.period_from} to ${row.period_to}: ${report.total.orders} orders, $${report.total.revenue.toFixed(2)}.${best ? ` Best month: ${best.month}.` : ""}`,
    `Top products: ${report.top_products.slice(0, 5).map((p) => `${p.product} ($${p.revenue.toFixed(2)})`).join("; ")}.`,
    `Top customers: ${report.top_customers.slice(0, 5).map((c) => `${c.customer} ($${c.revenue.toFixed(2)})`).join("; ")}.`,
    published ? "The report is published." : "The report is ready but not published yet: a company admin publishes it with approve_report.",
  ].join("\n");
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: {
      run_id: row.run_id,
      published,
      period: { from: row.period_from, to: row.period_to },
      total: report.total,
      by_month: report.by_month,
      top_products: report.top_products.slice(0, 5),
      top_customers: report.top_customers.slice(0, 5),
    },
  };
}

function statusMessage(row: RunRow): string {
  if (row.status === "running" && row.steps_total > 0) return `${row.current_step} (${row.steps_done} of ${row.steps_total} months read)`;
  return row.reason ? `${row.current_step}: ${row.reason}` : row.current_step;
}

// The task as tasks/get returns it. The Workflow's states are mapped, never stored twice:
//   running                  -> working
//   awaiting_confirmation    -> input_required (with the question to ask the person)
//   awaiting_approval        -> completed (the report is built; publishing is a separate approval)
//   published                -> completed
//   refused, expired, failed -> failed, with the reason
//   cancelled                -> cancelled
export function taskView(row: RunRow, caller: Identity) {
  const base = {
    taskId: row.run_id,
    createdAt: row.created_at,
    lastUpdatedAt: row.updated_at,
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
    statusMessage: statusMessage(row),
  };
  switch (row.status) {
    case "awaiting_confirmation": {
      // Only the person who started the task is asked: a colleague sees it working, and cannot
      // answer it (tasks/update checks this too).
      if (row.user_id !== caller.userId) return { ...base, status: "working" as const };
      return {
        ...base,
        status: "input_required" as const,
        inputRequests: {
          [CONFIRM_KEY]: {
            method: "elicitation/create",
            params: {
              mode: "form",
              message: `This report covers ${row.steps_total} months (${row.period_from} to ${row.period_to}), more than a year of orders. Run it?`,
              requestedSchema: { type: "object", properties: { confirm: { type: "boolean", title: "Run the report", description: "Yes to run it, no to cancel." } }, required: ["confirm"] },
            },
          },
        },
      };
    }
    case "awaiting_approval":
    case "published":
      return { ...base, status: "completed" as const, result: resultOf(row) };
    case "refused":
    case "expired":
    case "failed":
      return { ...base, status: "failed" as const, error: { code: -32603, message: row.reason ?? `The report ${row.status}.` } };
    case "cancelled":
      return { ...base, status: "cancelled" as const };
    default:
      return { ...base, status: "working" as const };
  }
}

// The elicitation answer: { action: "accept", content: { confirm: true } }. Anything else is a no.
export function isConfirmed(response: unknown): boolean {
  if (typeof response !== "object" || response === null) return false;
  const r = response as { action?: unknown; content?: { confirm?: unknown } };
  return r.action === "accept" && r.content?.confirm === true;
}

// The answer to the confirmation question, from tasks/update (or the confirm_report fallback tool).
// It goes on to the waiting Workflow run, which checks it again (same person, still a member)
// before it carries on. Returns false when nothing was waiting.
export async function sendConfirmation(ctx: HasAuthInfo, taskId: string, confirmed: boolean): Promise<boolean> {
  const caller = getIdentity(ctx);
  const row = await loadRun(ctx, caller, taskId);
  // Someone else's task, and a colleague's task, look the same as no task.
  if (!row || row.user_id !== caller.userId) throw unknownTask();
  if (row.status !== "awaiting_confirmation") return false;
  await inSpan("workflow.sendEvent", { "workflow.event": CONFIRM_EVENT }, async () => (await env.SALES_REPORT.get(taskId)).sendEvent({ type: CONFIRM_EVENT, payload: { confirmedBy: caller.userId, confirmed } }));
  return true;
}

// tasks/cancel: records the cancel, then stops the Workflow run behind the task. Only the person
// who started the task, or a company admin, may cancel it.
export async function cancelTask(ctx: HasAuthInfo, taskId: string): Promise<void> {
  const caller = getIdentity(ctx);
  const row = await loadRun(ctx, caller, taskId);
  if (!row || (row.user_id !== caller.userId && caller.role !== "admin")) throw unknownTask();
  if (["published", "refused", "expired", "failed", "cancelled"].includes(row.status)) return; // already over
  // Record the cancel first (guarded by the status), so a step still in flight cannot undo it,
  // then stop the run. A run that finished by itself meanwhile cannot be terminated: that is fine.
  const by = row.user_id === caller.userId ? "the person who started it" : "a company admin";
  const cancelled = await cancelRun(tenantEnvelope(caller), taskId, `Cancelled by ${by}.`);
  if (!cancelled) return;
  try {
    await inSpan("workflow.terminate", { "workflow.name": "sales-report" }, async () => (await env.SALES_REPORT.get(taskId)).terminate());
  } catch (error) {
    logFailure("workflow: could not terminate a cancelled run", error);
  }
}
