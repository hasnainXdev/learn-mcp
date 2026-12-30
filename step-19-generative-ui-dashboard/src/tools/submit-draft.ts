import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { nudgeEvents } from "../events/queue";
import { tenantEnvelope } from "../tenant";
import { forTenant, withDatabaseErrors } from "../db";
import { createOrder } from "../sales/create-order";
import { checkOrderInput, today } from "../sales/order-check";
import { checkWriteLimit, userState } from "../state/user-object";
import { toolError } from "../tool-errors";

const inputSchema = z.object({}).strict();
const outputSchema = z.object({
  submitted: z.literal(true),
  order_id: z.number().describe("The order's number, unique within the company."),
  already_saved: z.boolean().describe("True when an earlier submit had already saved this draft as this order, so nothing new was created."),
  total: z.number().optional().describe("The order's total in US dollars. Present when the order was created by this call."),
});

export function registerSubmitDraftTool(server: McpServer): void {
  server.registerTool(
    "submit_draft",
    {
      title: "Place my draft order",
      description: `Turn the signed-in user's own draft order (built with add_to_draft) into a real, saved order, with the same checks and prices as create_order. Use it only when the user says to place or submit the draft, after view_draft has shown them what is in it. The draft is cleared only after the order is saved. If it fails with a validation error nothing was saved and the draft is kept: fix it with add_to_draft (or clear_draft) and submit again. If the connection drops, calling submit_draft again is safe: it never creates the same draft's order twice, and says already_saved when it was saved the first time. On success, tell the user the order number. It counts towards the limit of 20 write calls per minute.`,
      inputSchema,
      outputSchema,
      // It adds an order and discards the draft it came from; repeating it for the same draft changes nothing more.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withDatabaseErrors(
      "place the draft order",
      async (_args, caller, ctx) => {
        const limited = await checkWriteLimit(caller);
        if (limited) return limited;
        const state = userState(caller);
        const draft = await state.view();
        if (!draft || draft.items.length === 0) return toolError("You have no draft order to place. Build one with add_to_draft first.");

        const input = { customer_id: draft.customer_id, customer_name: draft.customer_name, order_date: draft.order_date ?? today(), items: draft.items };
        const problems = checkOrderInput(input);
        if (problems.length > 0) {
          return toolError(`The draft was not placed and is kept. Fix ${problems.length === 1 ? "this" : "these"} with add_to_draft, then call submit_draft again:\n${problems.map((p) => `- ${p}`).join("\n")}`);
        }

        // The order and the note "this draft became this order" are saved in ONE transaction,
        // so a retry after a dropped connection finds the note and creates nothing.
        const saved = await forTenant(
          ctx,
          async (client) => {
            const existing = await client.query<{ order_id: number }>("SELECT order_id FROM draft_submissions WHERE org_id = $1 AND draft_id = $2", [caller.orgId, draft.id]);
            if (existing.rows[0]) return { ok: true as const, order_id: existing.rows[0].order_id, already_saved: true, total: undefined };
            const result = await createOrder(client, caller.orgId, input);
            if (!result.ok) return { ok: false as const, problems: result.problems };
            await client.query("INSERT INTO draft_submissions (org_id, draft_id, order_id) VALUES ($1, $2, $3)", [caller.orgId, draft.id, result.order.order_id]);
            return { ok: true as const, order_id: result.order.order_id, already_saved: false, total: result.order.total };
          },
          { write: true },
        );
        if (!saved.ok) {
          return toolError(`The draft was not placed and is kept. Fix ${saved.problems.length === 1 ? "this" : "these"} with add_to_draft, then call submit_draft again:\n${saved.problems.map((p) => `- ${p}`).join("\n")}`);
        }

        // The order's events are saved with it; this asks the queue to deliver them.
        if (!saved.already_saved) await nudgeEvents(tenantEnvelope(caller));
        // Only now, with the order saved, is the draft cleared.
        await state.finishSubmit(draft.id);
        const text = saved.already_saved
          ? `This draft had already been saved as order ${saved.order_id}, so no second order was created. The draft is now cleared.`
          : `Placed order ${saved.order_id}: total ${saved.total?.toFixed(2)} US dollars. The draft is cleared.`;
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { submitted: true as const, order_id: saved.order_id, already_saved: saved.already_saved, ...(saved.total === undefined ? {} : { total: saved.total }) },
        };
      },
      "The order may or may not have been saved. It is safe to call submit_draft again: the same draft is never saved twice.",
    ),
  );
}
