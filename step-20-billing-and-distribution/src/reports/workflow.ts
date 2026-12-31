import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { ReportParams } from "./params";
import { runReport, type RunResult, type RunStep } from "./run";

// The Workflow class Cloudflare runs. It is bound in wrangler.jsonc as SALES_REPORT and
// exported from src/index.ts. All it does is hand the run to runReport (src/reports/run.ts).
export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<RunResult> {
    // Cloudflare's WorkflowStep has the same methods; the narrower type is only for tests.
    return runReport(event.payload, step as unknown as RunStep);
  }
}
