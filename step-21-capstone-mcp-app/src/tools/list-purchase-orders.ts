import type { McpServer } from "@modelcontextprotocol/server";
import { z, withDatabaseErrors, forTenant, ok } from "./common";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { PO_CARD_URI } from "../widgets/uris";

const outputSchema = z.object({
  purchase_orders: z.array(z.object({
    id: z.string(), supplier_name: z.string(), status: z.string(), note: z.string(),
    created_at: z.string(), item_count: z.number(), total_cents: z.number(),
  })),
});

export function registerListPurchaseOrdersTool(server: McpServer): void {
  registerAppTool(server, "list_purchase_orders", {
    title: "List purchase orders",
    description: "List purchase orders for the signed-in company. Use to review draft/approved/cancelled/received POs. Read-only.",
    annotations: { readOnlyHint: true },
    inputSchema: z.object({ limit: z.number().int().min(1).max(100).default(20) }),
    outputSchema,
    _meta: { ui: { resourceUri: PO_CARD_URI } },
  }, withDatabaseErrors("list purchase orders", async (args, _caller, ctx) => {
    return forTenant(ctx as never, async (client, caller) => {
      const { rows } = await client.query(
        `SELECT po.id, s.name as supplier_name, po.status, po.note,
                to_char(po.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') as created_at,
                COUNT(i.id)::int as item_count,
                COALESCE(SUM(i.quantity * i.unit_cost_cents),0)::int as total_cents
           FROM purchase_orders po
           JOIN suppliers s ON s.org_id=po.org_id AND s.id=po.supplier_id
           LEFT JOIN purchase_order_items i ON i.org_id=po.org_id AND i.purchase_order_id=po.id
          WHERE po.org_id=$1
          GROUP BY po.id, s.name, po.status, po.note, po.created_at
          ORDER BY po.created_at DESC, po.id DESC
          LIMIT $2`,
        [caller.orgId, args.limit],
      );
      return ok({ purchase_orders: rows }, `${rows.length} purchase orders.`);
    });
  }));
}
