import { logFailure } from "../log";
import { monthPages } from "./period";
import { APPROVAL_EVENT, APPROVAL_WAIT, approvalSchema, reportParamsSchema } from "./params";
import { buildReport, type MonthPart } from "./report";
import { publishReport, readMonthPage, saveReport, setStatus, starterProblem } from "./store";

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

export type RunResult = { status: "published" } | { status: "refused"; reason: string } | { status: "expired" };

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

    // 2. One page per calendar month. Each page is its own saved step.
    const parts: MonthPart[] = [];
    for (const page of monthPages(from, to)) {
      parts.push(await named(`read-${page.month}`, DATABASE, () => readMonthPage(envelope, runId, page)));
    }

    // 3. Add the pages up. Pure, so it needs no retries.
    const report = await named("compute-report", {}, async () => buildReport({ from, to }, parts));

    // 4. Save the report and mark the run as waiting.
    await named("save-report", DATABASE, () => saveReport(envelope, runId, report));

    // 5. Wait for an admin's approval. The run is paused: no CPU, no cost, for up to 7 days.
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

    // 6. Publish, after re-checking, right now, that the approver is still an admin and the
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
