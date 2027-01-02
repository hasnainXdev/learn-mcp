import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    "weekly_stock_check",
    {
      title: "Weekly stock check",
      description: "Start a weekly stock review for the signed-in company.",
      argsSchema: { focus: z.string().optional().describe("Optional focus, e.g. low stock or a supplier name.") },
    },
    async ({ focus }) => ({
      messages: [{
        role: "user",
        content: { type: "text", text: `Do a weekly stock check for this company.${focus ? ` Focus: ${focus}.` : ""} Use the weekly-reorder-review skill. Check low stock, supplier lead times, and propose reorder quantities. Show the stock table or reorder form when useful. Do not create or approve purchase orders unless I ask.` },
      }],
    }),
  );
}
