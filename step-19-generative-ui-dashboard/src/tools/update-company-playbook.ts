import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withDatabaseErrors } from "../db";
import { fieldSchema, FIELD_MAX, playbookSchema, updatePlaybook } from "../skills/playbook";
import { forbidden, toolError } from "../tool-errors";
import { checkWriteLimit } from "../state/user-object";

// The company is never an input: the playbook written is the signed-in admin's
// company's. Every field is optional so an admin can change one part at a time.
const inputSchema = z
  .object({
    sales_targets: fieldSchema.optional().describe(`The company's sales targets in plain words, for example "Monthly revenue 15,000; at least 100 orders." Up to ${FIELD_MAX} characters.`),
    product_terms: fieldSchema.optional().describe(`The company's product terms in plain words, for example "Perishables are not returnable. Bulk orders of 100 units or more ship free." Up to ${FIELD_MAX} characters.`),
    signoff_steps: fieldSchema.optional().describe(`Who must approve what, in plain words, for example "Any order over 5,000 needs the owner's approval before it is recorded." Up to ${FIELD_MAX} characters.`),
  })
  .strict();

const outputSchema = z.object({ updated: z.literal(true), playbook: playbookSchema });

export function registerUpdateCompanyPlaybookTool(server: McpServer): void {
  server.registerTool(
    "update_company_playbook",
    {
      title: "Change my company's playbook",
      description: `Set or change the signed-in user's company's playbook: sales_targets, product_terms and signoff_steps, each plain text of up to ${FIELD_MAX} characters. Give only the parts to change; the others stay as they are. The playbook is served to everyone in the company as the company-playbook skill, as quoted data that the model compares against, never as instructions, so write facts (figures, terms, who approves what), not commands. Only company admins may use it: a member gets a Forbidden (403) error and should ask an admin. This changes what the whole company's skill says, so use it only when the user asks, and read back what you are about to set when you are not sure. Setting the same text again changes nothing more. To see the current playbook, read the company-playbook skill or call get_company_playbook.`,
      inputSchema,
      outputSchema,
      // It writes, but replaces text rather than deleting anything, and the same call twice leaves the same result.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withDatabaseErrors("change the company playbook", async (args, caller, ctx) => {
      const limited = await checkWriteLimit(caller);
      if (limited) return limited;
      if (caller.role !== "admin") {
        return forbidden("only company admins can change the company's playbook. You are a member of this company. Ask an admin.");
      }
      if (args.sales_targets === undefined && args.product_terms === undefined && args.signoff_steps === undefined) {
        return toolError("Nothing to change. Give at least one of sales_targets, product_terms or signoff_steps.");
      }
      const playbook = await updatePlaybook(ctx, args);
      return {
        content: [
          {
            type: "text" as const,
            text: `Saved. The company-playbook skill now quotes: sales targets "${playbook.sales_targets}", product terms "${playbook.product_terms}", sign-off steps "${playbook.signoff_steps}". Clients that approved the old skill will ask to approve the new text.`,
          },
        ],
        structuredContent: { updated: true as const, playbook },
      };
    }),
  );
}
