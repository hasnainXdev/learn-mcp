import type { Client } from "pg";
import { forEnvelope } from "../db";
import type { HasAuthInfo, Identity } from "../identity";
import type { TenantEnvelope } from "../tenant";
import { companyUsage } from "../state/company-usage";
import { toolError } from "../tool-errors";
import { currentMonth, monthResetDate, PLANS, showUpgradeLink } from "./plans";
import { planStatusIn, readCompanyPlan } from "./store";

// The usage gate. secureTools() calls checkCompanyPlan() before every tool's
// handler (except the two billing tools), so writing a new tool cannot forget to
// check the plan. The count is read and incremented atomically in one
// CompanyUsage object named by the company, never by tool input.

export const BILLING_EXEMPT_TOOLS = new Set(["get_my_plan", "request_upgrade"]);

export interface BillingSnapshot {
  plan: string;
  limit: number;
  used: number;
  remaining: number;
  resetDate: string;
  status: "active" | "canceled";
  showUpgradeLink: boolean;
}

export async function billingSnapshot(ctx: HasAuthInfo, caller: Identity): Promise<BillingSnapshot> {
  const row = await readCompanyPlan(ctx);
  const plan = PLANS[row.plan];
  const usage = await companyUsage(caller).read(currentMonth(), plan.monthlyLimit);
  return {
    plan: plan.id,
    limit: usage.limit,
    used: usage.used,
    remaining: usage.remaining,
    resetDate: usage.resetDate,
    status: row.status,
    showUpgradeLink: showUpgradeLink(),
  };
}

// Returns a tool error to stop the call, or null to allow it (and consume one call).
export async function checkCompanyPlan(ctx: HasAuthInfo, caller: Identity, tool: string): Promise<ReturnType<typeof toolError> | null> {
  if (BILLING_EXEMPT_TOOLS.has(tool)) return null;

  const row = await readCompanyPlan(ctx);
  const plan = PLANS[row.plan];
  if (row.status === "canceled") {
    return toolError(
      `Payment (402): this company's subscription was canceled. Restore a paid plan to continue using Stockroom.${showUpgradeLink() ? " Ask an admin to run request_upgrade." : ""}`,
    );
  }

  const usage = await companyUsage(caller).consume(currentMonth(), plan.monthlyLimit);
  if (!usage.allowed) {
    return toolError(
      `Payment (402): this company has used all ${usage.limit} tool calls allowed on the ${plan.label} plan this month. The count resets on ${monthResetDate(usage.month)}.${showUpgradeLink() ? " Ask an admin to run request_upgrade." : ""}`,
    );
  }
  return null;
}

// The monthly allowance of the caller's plan, for tools that say what an action will cost.
export async function monthlyLimit(ctx: HasAuthInfo): Promise<number> {
  return PLANS[(await readCompanyPlan(ctx)).plan].monthlyLimit;
}

// The same check for work that runs after the request (a queued import batch or a
// Workflow step): a canceled or exhausted plan stops the work before it touches data.
// `units` is what the work costs; 0 only checks that the plan was not canceled.
export async function checkBackgroundPlan(
  caller: { orgId: string; userId: string },
  client: Client,
  action: string,
  units = 1,
): Promise<ReturnType<typeof toolError> | null> {
  const { status, plan } = await planStatusIn(client, caller.orgId);
  const limit = PLANS[plan].monthlyLimit;
  if (status === "canceled") {
    return toolError(`Payment (402): this company's subscription was canceled, so the ${action} stopped.`);
  }
  if (units === 0) return null;
  const usage = await companyUsage(caller).consume(currentMonth(), limit, units);
  if (!usage.allowed) {
    return toolError(
      `Payment (402): the ${action} needs ${units} tool call(s) and this company has ${usage.remaining} of ${limit} left on the ${PLANS[plan].label} plan this month, so it stopped.`,
    );
  }
  return null;
}

// The same run-time check for a Workflow step that opens its own transaction.
export async function backgroundPlanProblem(envelope: TenantEnvelope, action: string, units = 1): Promise<ReturnType<typeof toolError> | null> {
  return forEnvelope(
    envelope,
    (client) => checkBackgroundPlan({ orgId: envelope.orgId, userId: envelope.userId }, client, action, units),
    { write: false },
  );
}
