import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getIdentity } from "../identity";
import { logFailure } from "../log";
import { removeMember } from "../members";
import { forbidden, refusalToResult, toolError } from "../tool-errors";
import { checkWriteLimit } from "../state/user-object";
import { confirmationInput, confirmationOutput, requireConfirmation } from "../security/confirm";

// The person is named by email. The company is never an input: only people in the
// admin's own company can be removed.
const inputSchema = z
  .object({
    email: z.string().trim().email("email must be a valid email address.").max(254, "email is too long."),
    ...confirmationInput,
  })
  .strict();

const outputSchema = z.object({
  removed: z.literal(true).optional(),
  email: z.string().optional(),
  role: z.enum(["member", "admin"]).optional().describe("The role they had."),
  ...confirmationOutput,
});

export function registerRemoveMemberTool(server: McpServer): void {
  server.registerTool(
    "remove_member",
    {
      title: "Remove someone from my company",
      description:
        "Remove a person, found by email address, from the signed-in user's company. Only company admins may use it: a member gets a Forbidden (403) error. The person loses access on their very next call, and their saved connections to this company are ended; they can be invited again later. It will not remove the company's only admin. This cannot be undone by this tool, so use it only when the user clearly asks for it. Because it is destructive, it never runs on the first call: it answers with a summary and a confirmation_token (or, in a client that can show a form, asks the user to type the address). Show the summary to the user and only if they say yes call it again with the same email and the confirmation_token. Use list_company_members to find the right address.",
      inputSchema,
      outputSchema,
      // It deletes the membership (destructive). Calling it again finds nobody to remove and changes nothing more (idempotent).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const caller = getIdentity(ctx);
      if (caller.role !== "admin") {
        return forbidden("only company admins can remove people. You are a member of this company. Ask an admin.");
      }
      // Nothing below runs until a person has confirmed (src/security/confirm.ts).
      const gate = await requireConfirmation(args, ctx, {
        tool: "remove_member",
        summary: `This will remove ${args.email} from your company. They lose access on their very next call and their saved connections to this company are ended.`,
        word: args.email,
      });
      if (!gate.ok) return gate.reply;
      // Only a confirmed removal counts as a write: the question itself and a refused call do not.
      const limited = await checkWriteLimit(caller);
      if (limited) return limited;
      try {
        const result = await removeMember(caller, { email: args.email });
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
