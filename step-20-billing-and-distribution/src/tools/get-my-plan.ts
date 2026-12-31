import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { billingSnapshot } from "../billing/usage";
import { withDatabaseErrors } from "../db";
import { PLAN_URI } from "../widgets/uris";

const inputSchema = z.object({});

const outputSchema = z.object({
  plan: z.enum(["free", "pro", "team"]).describe("The company's current plan."),
  status: z.enum(["active", "canceled"]).describe("Whether the paid subscription is active."),
  limit: z.number().int().nonnegative().describe("Monthly tool calls allowed on this plan."),
  used: z.number().int().nonnegative().describe("Tool calls used by this company this month."),
  remaining: z.number().int().nonnegative().describe("Tool calls left this month."),
  reset_date: z.string().describe("When the monthly count resets (YYYY-MM-DD, UTC)."),
  show_upgrade_link: z.boolean().describe("False for a ChatGPT listing, where upgrade links are hidden."),
  can_upgrade: z.boolean().describe("True when the caller is an admin and the listing allows upgrades."),
});

export function registerGetMyPlanTool(server: McpServer): void {
  server.registerTool(
    "get_my_plan",
    {
      title: "Show my company's plan and usage",
      description:
        "Show the signed-in user's company's current plan (free, pro or team), status, how many tool calls it has used this month, the monthly limit, how many calls remain and when the count resets. Use it when the user asks about their plan, limits or billing, or after an upgrade or cancellation. Any member may use it. The company comes from the verified sign-in, never from an argument. In chats that can draw screens it shows a plan panel; a ChatGPT listing drops the upgrade link but keeps the limits. It only reads and changes nothing.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: PLAN_URI }, "ui/resourceUri": PLAN_URI },
    },
    withDatabaseErrors("read the company plan", async (_args, caller, ctx) => {
      const snap = await billingSnapshot(ctx, caller);
      const canUpgrade = caller.role === "admin" && snap.showUpgradeLink;
      return {
        content: [
          {
            type: "text" as const,
            text: `Plan: ${snap.plan} (${snap.status}). ${snap.used} of ${snap.limit} tool calls used this month, ${snap.remaining} left; the count resets on ${snap.resetDate}.${canUpgrade ? " An admin can run request_upgrade to change the plan." : ""}`,
          },
        ],
        structuredContent: {
          plan: snap.plan,
          status: snap.status,
          limit: snap.limit,
          used: snap.used,
          remaining: snap.remaining,
          reset_date: snap.resetDate,
          show_upgrade_link: snap.showUpgradeLink,
          can_upgrade: canUpgrade,
        },
      };
    }),
  );
}
