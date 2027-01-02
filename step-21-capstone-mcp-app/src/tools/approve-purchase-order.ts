import type { McpServer } from "@modelcontextprotocol/server";
import { z, ok, withDatabaseErrors, forTenant, requireManager } from "./common";
import { toolError } from "../tool-errors";
import { requireConfirmation, confirmationInput } from "../security/confirm";

export function registerApprovePurchaseOrderTool(server: McpServer): void {
  server.registerTool("approve_purchase_order", {
    title: "Approve purchase order",
    description: "Approve a draft purchase order. Manager only. Requires confirmation before taking effect.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: z.object({ purchase_order_id: z.string().min(1), ...confirmationInput }),
    outputSchema: z.object({ purchase_order_id: z.string().optional(), status: z.string().optional(), confirmation_required: z.boolean().optional(), confirmation_token: z.string().optional(), summary: z.string().optional(), expires_in_seconds: z.number().optional() }),
  }, withDatabaseErrors("approve purchase order", async (args, caller, ctx) => {
    const denied = requireManager(caller); if (denied) return denied;
    return forTenant(ctx as never, async (client) => {
      const { rows } = await client.query(`SELECT id, status, supplier_id FROM purchase_orders WHERE org_id=$1 AND id=$2`, [caller.orgId, args.purchase_order_id]);
      const po = rows[0];
      if (!po) return toolError("Purchase order not found in this company.");
      if (po.status !== "draft") return toolError(`Only draft purchase orders can be approved (current: ${po.status}).`);
      const gate = await requireConfirmation(args, ctx as never, { tool: "approve_purchase_order", summary: `Approve purchase order ${po.id} (${po.status}) for this company.`, word: "APPROVE" });
      if (!gate.ok) return gate.reply;
      await client.query(`UPDATE purchase_orders SET status='approved', approved_by=$3, approved_at=now() WHERE org_id=$1 AND id=$2 AND status='draft'`, [caller.orgId, args.purchase_order_id, caller.userId]);
      return ok({ purchase_order_id: args.purchase_order_id, status: "approved" }, "Purchase order approved.");
    }, { write: true });
  }));
}
