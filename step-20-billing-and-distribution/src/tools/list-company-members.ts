import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getIdentity } from "../identity";
import { listMembers } from "../members";
import { forbidden, toolError } from "../tool-errors";
import { logFailure } from "../log";

// The company is never an input: it is the one the person chose when they
// connected, taken from the verified token. There is nothing here to point at
// another company.
const inputSchema = z.object({
  limit: z
    .number()
    .int("limit must be a whole number from 1 to 100.")
    .min(1, "limit is too small. Use a whole number from 1 to 100.")
    .max(100, "limit is too large. Use a whole number from 1 to 100, and page with offset for more.")
    .default(50)
    .describe("Maximum number of people to return, 1 to 100. Defaults to 50."),
  offset: z
    .number()
    .int("offset must be a whole number, 0 or more.")
    .min(0, "offset cannot be negative. Use 0 for the first page.")
    .default(0)
    .describe("How many people to skip, for paging. Use the nextOffset from the previous result."),
});

const outputSchema = z.object({
  total: z.number().describe("How many people are in the company in all."),
  members: z
    .array(
      z.object({
        userId: z.string().describe("The person's id."),
        name: z.string().describe("The person's name."),
        email: z.string().describe("The person's email address."),
        role: z.enum(["member", "admin"]).describe("What the person may do in the company."),
        joinedAt: z.string().describe("When they joined, as an ISO 8601 string."),
      }),
    )
    .describe("The people on this page, in the order they joined."),
  nextOffset: z
    .number()
    .optional()
    .describe("Present only when more people exist. Pass it as offset to get the next page."),
});

export function registerListCompanyMembersTool(server: McpServer): void {
  server.registerTool(
    "list_company_members",
    {
      title: "Show who is in my company",
      description:
        "List the people in the signed-in user's company, with each person's name, email and role (member or admin). Use it when the user asks who is in their company or team, or who the admins are. Only company admins may use it: a member gets a Forbidden (403) error, and the way to get access is to ask an admin. It lists the company the user chose when they connected, and it changes nothing.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit, offset }, ctx) => {
      // The role is read from the database on this request (see mcp-auth.ts),
      // so an admin who was just demoted is refused straight away.
      const tenant = getIdentity(ctx);
      const { role } = tenant;
      if (role !== "admin") {
        return forbidden(
          "only company admins can list the company's members. You are a member of this company. Ask an admin if you need this information.",
        );
      }

      try {
        const { members, total } = await listMembers(tenant, limit, offset);
        const nextOffset = offset + members.length < total ? offset + members.length : undefined;
        const lines = members.map((m) => `- ${m.name} <${m.email}>: ${m.role}`);
        const summary =
          members.length > 0
            ? `${total} ${total === 1 ? "person" : "people"} in the company. Showing ${members.length}:\n${lines.join("\n")}`
            : `${total} ${total === 1 ? "person" : "people"} in the company. None on this page: offset ${offset} is past the end.`;
        return {
          content: [
            {
              type: "text" as const,
              text: summary + (nextOffset !== undefined ? `\nMore people exist: call again with offset ${nextOffset}.` : ""),
            },
          ],
          structuredContent: { total, members, ...(nextOffset !== undefined ? { nextOffset } : {}) },
        };
      } catch (error) {
        // The real error goes to the logs; the model gets a safe message.
        logFailure("members: could not list the company's members", error);
        return toolError(
          "Could not list the company's members: the member list is temporarily unavailable. Try again in a moment.",
        );
      }
    },
  );
}
