import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getIdentity } from "../identity";
import { logFailure } from "../log";
import { listMyCompanies } from "../members";
import { toolError } from "../tool-errors";

// No input at all: it lists the signed-in person's own companies.
const inputSchema = z.object({});

const outputSchema = z.object({
  companies: z
    .array(
      z.object({
        id: z.string().describe("The company's id."),
        name: z.string().describe("The company's name."),
        role: z.enum(["member", "admin"]).describe("What the person may do in that company."),
        current: z.boolean().describe("True for the company this connection works in."),
      }),
    )
    .describe("Every company the person belongs to."),
});

export function registerListMyCompaniesTool(server: McpServer): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "Show my companies",
      description:
        "List every company the signed-in user belongs to, with their role in each, and mark the one this connection works in. Use it when the user asks which companies they belong to, or wants to work in another company. This tool cannot switch companies, and neither can any other: a connection works in the one company the user chose when they connected. To work in another company, tell the user to disconnect and connect this connector again, and to choose that company on the sign-in screen. It only reads and changes nothing.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      const caller = getIdentity(ctx);
      try {
        const companies = (await listMyCompanies(caller)).map((company) => ({ ...company, current: company.id === caller.orgId }));
        const lines = companies.map((c) => `- ${c.name} (${c.role})${c.current ? " <- this connection" : ""}`);
        const others = companies.length > 1;
        return {
          content: [
            {
              type: "text" as const,
              text:
                `You belong to ${companies.length} ${companies.length === 1 ? "company" : "companies"}:\n${lines.join("\n")}` +
                (others
                  ? "\nTo work in another company, disconnect and connect this connector again, then choose that company when asked. No tool can switch companies for you."
                  : ""),
            },
          ],
          structuredContent: { companies },
        };
      } catch (error) {
        logFailure("members: could not list the caller's companies", error);
        return toolError("Could not list your companies: the sign-in data is temporarily unavailable. Try again in a moment.");
      }
    },
  );
}
