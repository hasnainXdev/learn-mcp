import { inputRequired, type InputRequiredResult, type ServerContext } from "@modelcontextprotocol/server";
import { CLIENT_CAPABILITIES_META_KEY } from "@modelcontextprotocol/server";
import { elicitationCodec, requireConfirmation, type Confirmation } from "../security/confirm";
import type { PaidPlanId } from "./plans";

// Billing uses the same two patterns as step 16's confirmations:
//  - URL-mode elicitation opens Stripe Checkout outside the chat for callers that
//    support it (no payment form inside the widget);
//  - a plain checkout link is the fallback for clients without it.

// URL mode is its own capability: a client with forms only cannot open a link for us.
export function clientCanElicitUrl(ctx: ServerContext): boolean {
  const caps = (ctx.mcpReq.envelope as Record<string, unknown> | undefined)?.[CLIENT_CAPABILITIES_META_KEY] as { elicitation?: { url?: unknown } } | undefined;
  return caps?.elicitation?.url !== undefined;
}

export interface UpgradeResult extends Record<string, unknown> {
  content: { type: "text"; text: string }[];
  structuredContent: { plan: PaidPlanId; checkout_url: string; status: string };
}

export async function upgradeResponse(ctx: ServerContext, plan: PaidPlanId, url: string): Promise<InputRequiredResult | UpgradeResult> {
  if (clientCanElicitUrl(ctx)) {
    return inputRequired({
      inputRequests: {
        upgrade: inputRequired.elicitUrl({
          message: `Open Stripe Checkout to move this company to the ${plan} plan. Payment happens on Stripe, outside the chat.`,
          url,
        }),
      },
      requestState: await elicitationCodec().mint({ tool: "request_upgrade", args: plan }, ctx),
    });
  }
  return {
    content: [{ type: "text", text: `Open this Stripe Checkout link to move this company to the ${plan} plan (payment happens on Stripe, outside the chat): ${url}\nThe plan changes only after Stripe confirms the payment; check with get_my_plan.` }],
    structuredContent: { plan, checkout_url: url, status: "checkout_ready" },
  };
}

// The retry after a URL-mode elicitation. No second Checkout session is made, and
// the plan is not treated as changed: only Stripe's webhook does that.
export function upgradeAnswer(ctx: ServerContext, plan: PaidPlanId): UpgradeResult | null {
  const sealed = ctx.mcpReq.requestState<{ tool: string; args: string }>();
  if (sealed === undefined || sealed.tool !== "request_upgrade" || sealed.args !== plan) return null;
  const action = (ctx.mcpReq.inputResponses?.upgrade as { action?: string } | undefined)?.action;
  const opened = action === "accept";
  return {
    content: [{ type: "text", text: opened ? `Finish the payment on Stripe's page, then call get_my_plan to confirm the ${plan} plan.` : "Checkout was not opened, so the plan is unchanged." }],
    structuredContent: { plan, checkout_url: "", status: opened ? "checkout_opened" : "declined" },
  };
}

// Before an action that uses a large part of the monthly allowance, the server
// itself stops and asks (form mode or the sealed two-call fallback). The model
// cannot talk itself out of this check.
export async function confirmCostShare(
  args: { confirmation_token?: string },
  ctx: ServerContext,
  what: { tool: string; estimatedCalls: number; limit: number; detail: string },
): Promise<Awaited<ReturnType<typeof requireConfirmation>> | null> {
  const share = what.estimatedCalls / Math.max(1, what.limit);
  if (share < 0.1) return null;
  const confirmation: Confirmation = {
    tool: what.tool,
    summary: `${what.detail} This will use about ${what.estimatedCalls} of this company's ${what.limit} tool calls this month (${Math.round(share * 100)}% of the plan).`,
    word: "SPEND",
  };
  return requireConfirmation(args, ctx, confirmation);
}
