import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { upgradeAnswer, upgradeResponse } from "../billing/elicitation";
import { showUpgradeLink } from "../billing/plans";
import { createCheckoutSession } from "../billing/stripe";
import { recordCheckoutSession } from "../billing/store";
import { withDatabaseErrors } from "../db";
import { checkWriteLimit } from "../state/user-object";
import { toolError } from "../tool-errors";
import { logFailure } from "../log";

const inputSchema = z.object({
  plan: z.enum(["pro", "team"]).describe("The paid plan to move this company to: pro (2,000 calls/month, $19) or team (10,000 calls/month, $79)."),
});

const outputSchema = z.object({
  plan: z.enum(["pro", "team"]).describe("The plan the Checkout session is for."),
  checkout_url: z.string().describe("The Stripe Checkout URL; empty on the retry after the link was offered."),
  status: z.string().describe("checkout_ready when a link is returned; checkout_opened or declined after the URL-mode retry."),
});

export function registerRequestUpgradeTool(server: McpServer): void {
  // A ChatGPT listing may not sell or promote a subscription, so it has no such tool.
  if (!showUpgradeLink()) return;
  server.registerTool(
    "request_upgrade",
    {
      title: "Upgrade my company's plan",
      description:
        "Start a Stripe Checkout session to move the signed-in user's company to the pro or team plan (a company admin only). Nothing changes until payment completes on Stripe, outside the chat; the server then applies the verified webhook and get_my_plan shows the new limit. The company comes from the verified sign-in, never from an argument.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    withDatabaseErrors("start checkout", async (args, caller, ctx) => {
      if (caller.role !== "admin") {
        return toolError("Forbidden (403): only company admins can change the plan. You are a member of this company. Ask an admin.");
      }
      const answered = upgradeAnswer(ctx, args.plan);
      if (answered) return answered;
      const limited = await checkWriteLimit(caller);
      if (limited) return limited;
      let session: { id: string; url: string };
      try {
        session = await createCheckoutSession({ orgId: caller.orgId, userId: caller.userId, plan: args.plan, origin: env.BETTER_AUTH_URL });
      } catch (error) {
        logFailure("billing: could not create a Checkout session", error);
        return toolError("Could not start Stripe Checkout. The plan is unchanged. Try again in a moment.");
      }
      await recordCheckoutSession(ctx, caller.orgId, session.id, args.plan, caller.userId);
      return upgradeResponse(ctx, args.plan, session.url);
    }),
  );
}
