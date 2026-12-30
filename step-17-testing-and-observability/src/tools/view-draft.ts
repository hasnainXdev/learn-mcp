import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withDatabaseErrors } from "../db";
import { textTable } from "../sales/format";
import { draftSchema } from "../state/draft";
import { userState } from "../state/user-object";

const inputSchema = z.object({}).strict();
const outputSchema = z.object({
  has_draft: z.boolean(),
  draft: draftSchema.optional().describe("Present only when has_draft is true."),
});

export function registerViewDraftTool(server: McpServer): void {
  server.registerTool(
    "view_draft",
    {
      title: "Show my draft order",
      description:
        "Show the signed-in user's own draft order, as built so far with add_to_draft: the customer, the date and each product line, and when an untouched draft will be cleared. Use it to review the draft before submit_draft, or when the user asks what is in their draft. It says so if there is no draft. It only reads and changes nothing, and does not count towards the write limit.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withDatabaseErrors("read the draft", async (_args, caller) => {
      const draft = await userState(caller).view();
      if (!draft) {
        return { content: [{ type: "text" as const, text: "You have no draft order. Start one with add_to_draft." }], structuredContent: { has_draft: false } };
      }
      const table = textTable(["product", "quantity"], draft.items.map((l) => ({ product: l.product_name ?? `product ${l.product_id}`, quantity: l.quantity })));
      return {
        content: [{ type: "text" as const, text: `Draft order: customer ${draft.customer_name ?? draft.customer_id ?? "not chosen yet"}, date ${draft.order_date ?? "today"}, last changed ${draft.updated_at}, cleared if untouched by ${draft.expires_at}.\n${draft.items.length > 0 ? table : "(no lines yet)"}` }],
        structuredContent: { has_draft: true, draft },
      };
    }),
  );
}
