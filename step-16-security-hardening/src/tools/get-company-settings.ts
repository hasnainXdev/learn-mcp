import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withDatabaseErrors } from "../db";
import { getSettings, settingsSchema } from "../settings";

// The company is never an input: it is the one the person chose when they
// connected, taken from the verified token. There is nothing to point at another.
const inputSchema = z.object({});

const outputSchema = z.object({
  configured: z.boolean().describe("False when the company has not set its settings yet."),
  settings: settingsSchema.optional().describe("The company's settings. Present only when configured is true."),
});

export function registerGetCompanySettingsTool(server: McpServer): void {
  server.registerTool(
    "get_company_settings",
    {
      title: "Show my company's settings",
      description:
        "Show the signed-in user's company's own settings: the currency it reports in (currency, a 3-letter code), the month its fiscal year starts (fiscal_year_start_month, 1 for January to 12 for December) and its sales threshold (sales_threshold, a number). Use it when the user asks how their company is set up, or before answering a question that depends on the company's currency, fiscal year or threshold. Any member may use it. If the company has not set them yet, it says so (configured is false) and invents no defaults: an admin can set them with update_company_settings. It only reads and changes nothing.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withDatabaseErrors("read the company settings", async (_args, _caller, ctx) => {
      const settings = await getSettings(ctx);
      if (!settings) {
        return {
          content: [
            {
              type: "text" as const,
              text: "Your company has not set its settings yet (currency, fiscal year start, sales threshold). An admin can set them with update_company_settings.",
            },
          ],
          structuredContent: { configured: false },
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: `Company settings: currency ${settings.currency}, fiscal year starts in month ${settings.fiscal_year_start_month}, sales threshold ${settings.sales_threshold}.`,
          },
        ],
        structuredContent: { configured: true, settings },
      };
    }),
  );
}
