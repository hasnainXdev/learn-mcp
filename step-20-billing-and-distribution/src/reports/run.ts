import { backgroundPlanProblem } from "../billing/usage";
import { logFailure } from "../log";
import type { TenantEnvelope } from "../tenant";
import { monthPages } from "./period";
import { APPROVAL_EVENT, APPROVAL_WAIT, approvalSchema, CONFIRM_ABOVE_MONTHS, CONFIRM_EVENT, CONFIRM_WAIT, confirmationSchema, reportParamsSchema } from "./params";
import { buildReport, type MonthPart } from "./report";
import { cancelRun, publishReport, readMonthPage, requestConfirmation, resumeAfterConfirmation, saveReport, setStatus, starterProblem } from "./store";

// The report Workflow's logic, written against a minimal "step" so a test can run it with a
// stand-in (src/reports/workflow.ts hands it Cloudflare's real one).
//
// HOW A WORKFLOW RUNS. Each step.do(name, ...) runs its function and SAVES the result under
// that name. If the run is interrupted (a crash, a redeploy) it starts this function again from
// the top, but every step that already finished returns its saved result without running, so
// the run resumes where it stopped. Two consequences:
//   1. Code OUTSIDE a step.do runs again on every resume: keep it free of side effects.
//   2. A step that fails is retried, so each step must be safe to run twice (see store.ts).
// While the run waits in step.waitForEvent it is paused and uses no CPU.

export interface RunStep {
  do<T>(name: string, config: StepConfig, callback: () => Promise<T>): Promise<T>;
  do<T>(name: string, callback: () => Promise<T>): Promise<T>;
  waitForEvent<T>(name: string, options: { type: string; timeout?: string }): Promise<{ payload: T }>;
}
export interface StepConfig {
  retries?: { limit: number; delay: string; backoff?: "constant" | "linear" | "exponential" };
  timeout?: string;
}

// A step that touches the database: 3 retries, waiting longer each time.
const DATABASE: StepConfig = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" };

export type RunResult = { status: "published" } | { status: "refused"; reason: string } | { status: "expired" } | { status: "cancelled"; reason: string };

// Why a waiting report must NOT go on, or undefined when it may. Authority at run time: the answer
// must come from the person who started the run, who must still be a member right now.
async function confirmationProblem(envelope: TenantEnvelope, payload: unknown, timedOut: boolean): Promise<string | undefined> {
  if (timedOut) return `Nobody confirmed the report within ${CONFIRM_WAIT}, so it was cancelled.`;
  const parsed = confirmationSchema.safeParse(payload);
  if (!parsed.success) return "The confirmation was not valid, so the report was cancelled.";
  if (parsed.data.confirmedBy !== envelope.userId) return "The confirmation came from someone other than the person who started the report, so it was cancelled.";
  const gone = await starterProblem(envelope);
  if (gone) return "The person who started this report is no longer a member of the company, so the report was cancelled.";
  if (!parsed.data.confirmed) return "The person who started the report declined to run it, so it was cancelled.";
  return undefined;
}

export async function runReport(raw: unknown, step: RunStep): Promise<RunResult> {
  const { envelope, runId, from, to } = reportParamsSchema.parse(raw);
  let lastStep = "starting";
  const named = <T>(name: string, config: StepConfig, callback: () => Promise<T>) => {
    lastStep = name;
    return step.do(name, config, callback);
  };
  try {
    // 1. Is the person who asked still a member? A run can start long after the request.
    const start = await named("check-starter", DATABASE, async () => {
      const problem = await starterProblem(envelope);
      if (problem) {
        await setStatus(envelope, runId, "refused", "refused", problem);
        return { ok: false as const, reason: problem };
      }
      await setStatus(envelope, runId, "running", "starting");
      return { ok: true as const };
    });
    if (!start.ok) return { status: "refused", reason: start.reason };

    const planCheck = await named("check-plan", DATABASE, async () => {
      const error = await backgroundPlanProblem(envelope, "sales report", monthPages(from, to).length);
      if (error) {
        const reason = error.content[0].type === "text" ? error.content[0].text : "The company's plan no longer allows this report.";
        await setStatus(envelope, runId, "refused", "refused", reason);
        return { ok: false as const, reason };
      }
      return { ok: true as const };
    });
    if (!planCheck.ok) return { status: "refused", reason: planCheck.reason };

    const pages = monthPages(from, to);

    // 2. A report over more than a year is big, so the person who started it is asked first
    //    (the task goes to input_required; tasks/update sends the answer as an event).
    if (pages.length > CONFIRM_ABOVE_MONTHS) {
      await named("request-confirmation", DATABASE, () => requestConfirmation(envelope, runId, pages.length));
      let answer: { payload: unknown } | undefined;
      try {
        answer = await step.waitForEvent<unknown>("wait-for-confirmation", { type: CONFIRM_EVENT, timeout: CONFIRM_WAIT });
      } catch {
        answer = undefined;
      }
      const stop = await named("check-confirmation", DATABASE, async () => {
        const reason = await confirmationProblem(envelope, answer?.payload, answer === undefined);
        if (reason) await cancelRun(envelope, runId, reason);
        else await resumeAfterConfirmation(envelope, runId);
        return reason ?? null;
      });
      if (stop) return { status: "cancelled", reason: stop };
    }

    // 3. One page per calendar month. Each page is its own saved step, and each one moves the progress on.
    const parts: MonthPart[] = [];
    for (const [index, page] of pages.entries()) {
      parts.push(await named(`read-${page.month}`, DATABASE, () => readMonthPage(envelope, runId, page, { done: index + 1, total: pages.length })));
    }

    // 4. Add the pages up. Pure, so it needs no retries.
    const report = await named("compute-report", {}, async () => buildReport({ from, to }, parts));

    // 5. Save the report and mark the run as waiting.
    await named("save-report", DATABASE, () => saveReport(envelope, runId, report));

    // 6. Wait for an admin's approval. The run is paused: no CPU, no cost, for up to 7 days.
    let approval: { payload: unknown };
    try {
      approval = await step.waitForEvent<unknown>("wait-for-approval", { type: APPROVAL_EVENT, timeout: APPROVAL_WAIT });
    } catch {
      // The wait timed out: nobody approved in time.
      await named("expire", DATABASE, () => setStatus(envelope, runId, "expired", "expired", `Nobody approved the report within ${APPROVAL_WAIT}.`));
      return { status: "expired" };
    }
    // An approval that is not the shape approve_report sends is not an approval.
    const parsed = approvalSchema.safeParse(approval.payload);
    if (!parsed.success) {
      const reason = "The approval event was not valid, so the report was not published.";
      await named("refuse-bad-approval", DATABASE, () => setStatus(envelope, runId, "refused", "refused", reason));
      return { status: "refused", reason };
    }
    const approvedBy = parsed.data.approvedBy;

    // 7. Publish, after re-checking, right now, that the approver is still an admin and the
    //    starter still a member.
    return await named("publish", DATABASE, () => publishReport(envelope, runId, approvedBy));
  } catch (error) {
    // A step still failed after its retries. Say so in the row (the model reads it), then fail the run.
    logFailure("workflow: sales report failed", error);
    try {
      await step.do("mark-failed", DATABASE, () => setStatus(envelope, runId, "failed", "failed", `The step "${lastStep}" failed after retries. Start the report again.`));
    } catch {
      // The database is the reason it failed; the run is marked failed in Cloudflare either way.
    }
    throw error;
  }
}
