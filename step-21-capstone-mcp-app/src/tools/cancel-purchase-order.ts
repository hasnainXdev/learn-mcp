import type { McpServer } from "@modelcontextprotocol/server";
import { z, ok, withDatabaseErrors, forTenant, requireManager } from "./common";
import { toolError } from "../tool-errors";
import { requireConfirmation, confirmationInput } from "../security/confirm";

export function registerCancelPurchaseOrderTool(server: McpServer): void {
  server.registerTool("cancel_purchase_order", {
    title: "Cancel purchase order",
    description: "Cancel a draft or approved purchase order. Manager only. Requires confirmation before taking effect.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    inputSchema: z.object({ purchase_order_id: z.string().min(1), ...confirmationInput }),
    outputSchema: z.object({ purchase_order_id: z.string().optional(), status: z.string().optional(), confirmation_required: z.boolean().optional(), confirmation_token: z.string().optional(), summary: z.string().optional(), expires_in_seconds: z.number().optional() }),
  }, withDatabaseErrors("cancel purchase order", async (args, caller, ctx) => {
    const denied = requireManager(caller); if (denied) return denied;
    return forTenant(ctx as never, async (client) => {
      const { rows } = await client.query(`SELECT id, status FROM purchase_orders WHERE org_id=$1 AND id=$2`, [caller.orgId, args.purchase_order_id]);
      const po = rows[0];
      if (!po) return toolError("Purchase order not found in this company.");
      if (!['draft','approved'].includes(po.status)) return toolError(`Only draft/approved purchase orders can be cancelled (current: ${po.status}).`);
      const gate = await requireConfirmation(args, ctx as never, { tool: "cancel_purchase_order", summary: `Cancel purchase order ${po.id} (status ${po.status}). This cannot be undone by this server.`, word: "CANCEL" });
      if (!gate.ok) return gate.reply;
      await client.query(`UPDATE purchase_orders SET status='cancelled' WHERE org_id=$1 AND id=$2 AND status IN ('draft','approved')`, [caller.orgId, args.purchase_order_id]);
      return ok({ purchase_order_id: args.purchase_order_id, status: "cancelled" }, "Purchase order cancelled.");
    }, { write: true });
  }));
}
