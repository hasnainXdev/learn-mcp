import { z } from "zod";

// What a Workflow run is started with. The tenant envelope (company, person, request) comes
// from the verified token in start_sales_report, never from the tool's input. The run
// re-checks it against the database before it acts (see workflow-steps.ts).
export const reportParamsSchema = z.object({
  envelope: z.object({
    orgId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    userId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    requestId: z.string().min(1),
  }),
  runId: z.string().regex(/^[0-9a-f-]{36}$/),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export type ReportParams = z.infer<typeof reportParamsSchema>;

// The event an admin's approval sends, and the Workflow waits for.
export const APPROVAL_EVENT = "report-approval";
export const APPROVAL_WAIT = "7 days";
export const approvalSchema = z.object({ approvedBy: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) });

// A report over more than a year of orders waits for the person who started it to confirm
// (step 14). The answer reaches the Workflow as this event, sent by tasks/update.
export const CONFIRM_EVENT = "report-confirmation";
export const CONFIRM_WAIT = "1 day";
export const CONFIRM_ABOVE_MONTHS = 12;
export const confirmationSchema = z.object({ confirmedBy: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), confirmed: z.boolean() });
