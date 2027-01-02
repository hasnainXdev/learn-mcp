import type { McpServer } from "@modelcontextprotocol/server";
import { z, ok } from "./common";
import { getCompanySettings } from "../settings";
import { withDatabaseErrors } from "../db";

export function registerGetCompanySettingsTool(server: McpServer): void {
  server.registerTool("get_company_settings", {
    title: "Get company settings",
    description: "Read inventory settings for the signed-in company (currency, low-stock threshold, approval threshold). Read-only.",
    annotations: { readOnlyHint: true },
    inputSchema: z.object({}),
    outputSchema: z.object({ currency: z.string(), low_stock_threshold: z.number(), approval_required_above_cents: z.number() }),
  }, withDatabaseErrors("get company settings", async (_args, _caller, ctx) => {
    const settings = await getCompanySettings(ctx as never);
    return ok({ ...settings });
  }));
}
