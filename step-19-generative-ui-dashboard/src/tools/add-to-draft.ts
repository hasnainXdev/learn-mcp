import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withDatabaseErrors } from "../db";
import { dateSchema } from "../sales/filters";
import { draftLineSchema, draftSchema, MAX_LINES } from "../state/draft";
import { checkWriteLimit, userState } from "../state/user-object";
import { toolError } from "../tool-errors";

// The draft is the signed-in person's own: it lives in their UserState object, named from
// the verified company and user. There is no draft id, company or user in the input.
const inputSchema = z
  .object({
    customer_id: z.number().int("customer_id must be a whole number.").positive("customer_id must be a positive whole number.").optional().describe("The customer's id. Give this or customer_name, not both. Replaces any customer already in the draft."),
    customer_name: z.string().trim().min(1, "customer_name cannot be empty.").max(100, "customer_name is too long (100 characters at most).").optional().describe("The customer's exact name. Give this or customer_id, not both. Replaces any customer already in the draft."),
    order_date: dateSchema.optional().describe("The day of the sale as YYYY-MM-DD. Leave it out for today."),
    items: z.array(draftLineSchema).min(1, "items needs at least one line when it is given.").max(MAX_LINES, `items has too many lines: ${MAX_LINES} at most.`).optional().describe("Lines to add to the draft, each a product (product_id or product_name) and a quantity. A product already in the draft has its quantity increased."),
  })
  .strict();

const outputSchema = z.object({ draft: draftSchema });

export function registerAddToDraftTool(server: McpServer): void {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to my draft order",
      description: `Build the signed-in user's own draft order over several messages, without saving a real order yet. Each call adds what the user just said: the customer (customer_id or customer_name), the order_date, and/or product lines (items). A product that is already in the draft has the new quantity added to it. The draft is kept for this user until it is submitted, cleared, or untouched for 24 hours, and nobody else can see it. Nothing is checked against the catalog yet: submit_draft does that. Use it when the user is putting an order together in pieces; for a complete order in one go use create_order. Call view_draft to show the draft, then submit_draft only when the user says to place it. Not idempotent: the same call twice adds the quantity twice. It counts towards the limit of 20 write calls per minute.`,
      inputSchema,
      outputSchema,
      // It changes only this user's scratch draft, never a business record; calling it twice adds twice.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    withDatabaseErrors("update the draft", async (args, caller) => {
      const limited = await checkWriteLimit(caller);
      if (limited) return limited;
      if (args.customer_id !== undefined && args.customer_name !== undefined) return toolError("Give customer_id or customer_name, not both. Nothing was changed.");
      if (args.customer_id === undefined && args.customer_name === undefined && args.order_date === undefined && args.items === undefined) {
        return toolError("Nothing to add. Give a customer (customer_id or customer_name), an order_date, or items.");
      }
      const result = await userState(caller).change(args);
      if (!result.ok) return toolError(result.problem);
      const d = result.draft;
      return {
        content: [{ type: "text" as const, text: `Draft updated: customer ${d.customer_name ?? d.customer_id ?? "not chosen yet"}, ${d.items.length} line(s), ${d.items.reduce((n, l) => n + l.quantity, 0)} unit(s). It has not been saved as an order. Call view_draft to review it or submit_draft to place it.` }],
        structuredContent: { draft: d },
      };
    }),
  );
}
