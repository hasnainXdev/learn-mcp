import { backgroundPlanProblem } from "../billing/usage";
import { forEnvelope } from "../db";
import { currentRole } from "../members";
import type { TenantEnvelope } from "../tenant";
import type { MonthPage } from "./period";
import type { MonthPart, Report } from "./report";

// Everything a report run does to the database. Each function is safe to run twice, because a
// Workflow retries a step that failed halfway, and replays code after a restart:
//   - the writes are UPDATEs that set the same values again, or guarded by "WHERE status = ..."
//   - the report is saved once per run_id, so a retry can never make a second copy
//   - the reads change nothing
// The company comes from the run's tenant envelope (never from the work itself) and reaches
// the database through forEnvelope, so row-level security applies to a Workflow like a tool.

export type Status = "running" | "awaiting_confirmation" | "awaiting_approval" | "published" | "refused" | "expired" | "failed" | "cancelled";

export async function setStatus(envelope: TenantEnvelope, runId: string, status: Status, step: string, reason?: string): Promise<void> {
  await forEnvelope(
    envelope,
    // A cancelled run stays cancelled: whatever a step still in flight says, it does not undo a cancel.
    (client) =>
      client.query("UPDATE reports SET status = $3, current_step = $4, reason = $5, updated_at = now() WHERE org_id = $1 AND run_id = $2 AND status <> 'cancelled'", [
        envelope.orgId,
        runId,
        status,
        step.slice(0, 100),
        reason?.slice(0, 400) ?? null,
      ]),
    { write: true },
  );
}

// Authority at run time (AGENTS.md): who may do this is asked of the sign-in database NOW,
// not trusted from when the run began. Returns why not, or undefined when all is well.
export async function starterProblem(envelope: TenantEnvelope): Promise<string | undefined> {
  const role = await currentRole(envelope.orgId, envelope.userId);
  return role ? undefined : "The person who started this report is no longer a member of the company, so the report was not made.";
}

// One page of the report: one month of orders, read in a single transaction. It also records
// which page the run is on, so get_report_status can say.
export async function readMonthPage(envelope: TenantEnvelope, runId: string, page: MonthPage, progress?: { done: number; total: number }): Promise<MonthPart> {
  return forEnvelope(
    envelope,
    async (client) => {
      // steps_done is set to a number, never added to, so a retried step records the same value again.
      await client.query("UPDATE reports SET current_step = $3, steps_done = $4, steps_total = $5, updated_at = now() WHERE org_id = $1 AND run_id = $2 AND status IN ('running', 'awaiting_confirmation')", [
        envelope.orgId,
        runId,
        `reading ${page.month}`,
        progress?.done ?? 0,
        progress?.total ?? 0,
      ]);
      const args = [envelope.orgId, page.from, page.to];
      const total = await client.query<{ orders: number; revenue: number }>(
        `SELECT count(DISTINCT o.order_id)::int AS orders, COALESCE(round(sum(oi.quantity * oi.unit_price), 2), 0)::float8 AS revenue
           FROM orders o JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date <= $3::date`,
        args,
      );
      const products = await client.query<MonthPart["products"][number]>(
        `SELECT p.name AS product, c.name AS category, sum(oi.quantity)::int AS units, round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
           FROM order_items oi
           JOIN orders o     ON o.org_id = oi.org_id AND o.order_id = oi.order_id
           JOIN products p   ON p.org_id = oi.org_id AND p.product_id = oi.product_id
           JOIN categories c ON c.org_id = p.org_id  AND c.category_id = p.category_id
          WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date <= $3::date GROUP BY p.product_id, p.name, c.name ORDER BY revenue DESC, product LIMIT 200`,
        args,
      );
      const customers = await client.query<MonthPart["customers"][number]>(
        `SELECT cu.name AS customer, count(DISTINCT o.order_id)::int AS orders, round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
           FROM orders o
           JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
           JOIN customers cu   ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
          WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date <= $3::date GROUP BY cu.customer_id, cu.name ORDER BY revenue DESC, customer LIMIT 200`,
        args,
      );
      return { month: page.month, orders: total.rows[0].orders, revenue: total.rows[0].revenue, products: products.rows, customers: customers.rows };
    },
    { write: true },
  );
}

// Saves the finished report and moves the run to "awaiting approval". Keyed by run_id and
// guarded by the status, so a retry of this step saves the same report again, not a second one.
export async function saveReport(envelope: TenantEnvelope, runId: string, report: Report): Promise<void> {
  await forEnvelope(
    envelope,
    (client) =>
      client.query(
        `UPDATE reports SET report = $3::jsonb, status = 'awaiting_approval', current_step = 'waiting for approval', reason = NULL, updated_at = now()
          WHERE org_id = $1 AND run_id = $2 AND status IN ('running', 'awaiting_approval')`,
        [envelope.orgId, runId, JSON.stringify(report)],
      ),
    { write: true },
  );
}

export type PublishOutcome = { status: "published" } | { status: "refused"; reason: string };

// The last step. Right before the report is published it re-checks who is allowed to:
// the approver must STILL be an admin of this company, and the person who started the run
// STILL a member. If either has lost the right since, nothing is published and the run ends
// as refused, with the reason. (Hours or days can pass while a run waits for approval.)
export async function publishReport(envelope: TenantEnvelope, runId: string, approverId: string): Promise<PublishOutcome> {
  const refuse = async (reason: string): Promise<PublishOutcome> => {
    await setStatus(envelope, runId, "refused", "refused", reason);
    return { status: "refused", reason };
  };
  const approverRole = await currentRole(envelope.orgId, approverId);
  if (approverRole !== "admin") {
    return refuse(approverRole ? "The person who approved the report is no longer an admin of the company, so the report was not published." : "The person who approved the report is no longer a member of the company, so the report was not published.");
  }
  const problem = await starterProblem(envelope);
  if (problem) return refuse("The person who started this report is no longer a member of the company, so the report was not published.");
  const planError = await backgroundPlanProblem(envelope, "sales report publication", 0);
  if (planError) return refuse(planError.content[0].type === "text" ? planError.content[0].text : "The company's plan no longer allows this report.");

  await forEnvelope(
    envelope,
    (client) =>
      client.query(
        `UPDATE reports SET status = 'published', current_step = 'published', approved_by = $3, published_at = COALESCE(published_at, now()), reason = NULL, updated_at = now()
          WHERE org_id = $1 AND run_id = $2 AND status IN ('awaiting_approval', 'published')`,
        [envelope.orgId, runId, approverId],
      ),
    { write: true },
  );
  return { status: "published" };
}

// The run waits for the person who started it to confirm a very large report. Guarded by the
// status, so a retry of this step, or a cancel that came first, is left as it is.
export async function requestConfirmation(envelope: TenantEnvelope, runId: string, months: number): Promise<void> {
  await forEnvelope(
    envelope,
    (client) =>
      client.query(
        `UPDATE reports SET status = 'awaiting_confirmation', current_step = $3, steps_total = $4, updated_at = now()
          WHERE org_id = $1 AND run_id = $2 AND status IN ('running', 'awaiting_confirmation')`,
        [envelope.orgId, runId, `waiting for confirmation (${months} months)`, months],
      ),
    { write: true },
  );
}

// Moves a waiting run back to running once the starter confirmed.
export async function resumeAfterConfirmation(envelope: TenantEnvelope, runId: string): Promise<void> {
  await forEnvelope(
    envelope,
    (client) =>
      client.query("UPDATE reports SET status = 'running', current_step = 'confirmed', updated_at = now() WHERE org_id = $1 AND run_id = $2 AND status IN ('awaiting_confirmation', 'running')", [envelope.orgId, runId]),
    { write: true },
  );
}

// Ends a run as cancelled, with the reason. Only a run that has not finished can be cancelled,
// so a cancel that arrives after "published" changes nothing. Returns whether it cancelled.
export async function cancelRun(envelope: TenantEnvelope, runId: string, reason: string): Promise<boolean> {
  return forEnvelope(
    envelope,
    async (client) => {
      const done = await client.query(
        `UPDATE reports SET status = 'cancelled', current_step = 'cancelled', reason = $3, updated_at = now()
          WHERE org_id = $1 AND run_id = $2 AND status IN ('running', 'awaiting_confirmation', 'awaiting_approval')`,
        [envelope.orgId, runId, reason.slice(0, 400)],
      );
      return (done.rowCount ?? 0) > 0;
    },
    { write: true },
  );
}
