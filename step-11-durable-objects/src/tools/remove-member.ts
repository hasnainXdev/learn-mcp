import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getIdentity } from "../identity";
import { logFailure } from "../log";
import { removeMember } from "../members";
import { forbidden, refusalToResult, toolError } from "../tool-errors";
import { checkWriteLimit } from "../state/user-object";

// The person is named by email. The company is never an input: only people in the
// admin's own company can be removed.
const inputSchema = z
  .object({
    email: z.string().trim().email("email must be a valid email address.").max(254, "email is too long."),
  })
  .strict();

const outputSchema = z.object({
  removed: z.literal(true),
  email: z.string(),
  role: z.enum(["member", "admin"]).describe("The role they had."),
});

export function registerRemoveMemberTool(server: McpServer): void {
  server.registerTool(
    "remove_member",
    {
      title: "Remove someone from my company",
      description:
        "Remove a person, found by email address, from the signed-in user's company. Only company admins may use it: a member gets a Forbidden (403) error. The person loses access on their very next call, and their saved connections to this company are ended; they can be invited again later. It will not remove the company's only admin. This cannot be undone by this tool, so use it only when the user clearly asks for it, and confirm the address with the user first. Use list_company_members to find the right address.",
      inputSchema,
      outputSchema,
      // It deletes the membership (destructive). Calling it again finds nobody to remove and changes nothing more (idempotent).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const caller = getIdentity(ctx);
      const limited = await checkWriteLimit(caller);
      if (limited) return limited;
      if (caller.role !== "admin") {
        return forbidden("only company admins can remove people. You are a member of this company. Ask an admin.");
      }
      try {
        const result = await removeMember(caller, args);
        if (!result.ok) return refusalToResult(result);
        return {
          content: [
            {
              type: "text" as const,
              text: `Removed ${result.email} (${result.role}) from the company. Their access ends on their next call.`,
            },
          ],
          structuredContent: { removed: true as const, email: result.email, role: result.role },
        };
      } catch (error) {
        logFailure("members: could not remove", error);
        return toolError("Could not remove the person: the sign-in data is temporarily unavailable. Try again in a moment. Use list_company_members to check whether they are still listed before trying again.");
      }
    },
  );
}
