import type { McpServer } from "@modelcontextprotocol/server";
import { z, ok, requireManager } from "./common";
import { getCompanySettings, updateCompanySettings } from "../settings";
import { withDatabaseErrors } from "../db";

export function registerUpdateCompanySettingsTool(server: McpServer): void {
  server.registerTool("update_company_settings", {
    title: "Update company settings",
    description: "Update inventory settings for the signed-in company. Manager only. Use when asked to change currency, low-stock threshold, or approval threshold.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: z.object({
      currency: z.string().min(3).max(8).optional(),
      low_stock_threshold: z.number().int().min(0).max(100000).optional(),
      approval_required_above_cents: z.number().int().min(0).max(100000000).optional(),
    }),
    outputSchema: z.object({ currency: z.string(), low_stock_threshold: z.number(), approval_required_above_cents: z.number() }),
  }, withDatabaseErrors("update company settings", async (args, caller, ctx) => {
    const denied = requireManager(caller);
    if (denied) return denied;
    const next = await updateCompanySettings(ctx as never, args);
    return ok({ ...next }, "Settings updated.");
  }));
}
