import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withDatabaseErrors } from "../db";
import { settingsSchema, updateSettings } from "../settings";
import { forbidden, toolError } from "../tool-errors";
import { checkWriteLimit } from "../state/user-object";

// The company is never an input. Every field is optional because an admin may
// change one at a time; the first time all three are needed (there are no defaults).
const inputSchema = z
  .object({
    currency: settingsSchema.shape.currency.optional().describe("3-letter ISO 4217 code in capitals, for example USD or PKR."),
    fiscal_year_start_month: settingsSchema.shape.fiscal_year_start_month
      .optional()
      .describe("The month the fiscal year starts: 1 for January to 12 for December."),
    sales_threshold: settingsSchema.shape.sales_threshold.optional().describe("The company's sales threshold, a number of 0 or more in its currency."),
  })
  .strict();

const outputSchema = z.object({
  updated: z.literal(true),
  settings: settingsSchema,
});

export function registerUpdateCompanySettingsTool(server: McpServer): void {
  server.registerTool(
    "update_company_settings",
    {
      title: "Change my company's settings",
      description:
        "Set or change the signed-in user's company's settings: currency, fiscal_year_start_month (1 to 12) and sales_threshold. Give only the fields to change; the first time all three are needed, because there are no defaults. Only company admins may use it: a member gets a Forbidden (403) error and should ask an admin. This changes how the whole company's settings read for everyone, so use it only when the user asks to change them, and tell the user what you are about to set when you are not sure. Setting the same values again changes nothing more.",
      inputSchema,
      outputSchema,
      // It writes, but it replaces values rather than deleting anything, and the same call twice leaves the same result.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withDatabaseErrors("change the company settings", async (args, caller, ctx) => {
      const limited = await checkWriteLimit(caller);
      if (limited) return limited;
      // The role was read from the database for this request (src/mcp-auth.ts).
      if (caller.role !== "admin") {
        return forbidden("only company admins can change the company's settings. You are a member of this company. Ask an admin.");
      }
      if (args.currency === undefined && args.fiscal_year_start_month === undefined && args.sales_threshold === undefined) {
        return toolError("Nothing to change. Give at least one of currency, fiscal_year_start_month or sales_threshold.");
      }
      const result = await updateSettings(ctx, args);
      if (!result.ok) {
        return toolError(
          `The company has no settings yet, so there is nothing to fill in the rest from. Call update_company_settings again with all three: ${result.missing.join(", ")} are still needed.`,
        );
      }
      const { settings } = result;
      return {
        content: [
          {
            type: "text" as const,
            text: `Saved. Company settings are now: currency ${settings.currency}, fiscal year starts in month ${settings.fiscal_year_start_month}, sales threshold ${settings.sales_threshold}.`,
          },
        ],
        structuredContent: { updated: true as const, settings },
      };
    }),
  );
}
