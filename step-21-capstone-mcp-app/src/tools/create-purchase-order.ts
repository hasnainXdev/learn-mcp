import type { McpServer } from "@modelcontextprotocol/server";
import { z, ok, withDatabaseErrors, forTenant } from "./common";
import { toolError } from "../tool-errors";

const itemSchema = z.object({ product_id: z.string().min(1), quantity: z.number().int().min(1).max(100000) });

export function registerCreatePurchaseOrderTool(server: McpServer): void {
  server.registerTool("create_purchase_order", {
    title: "Create purchase order",
    description: "Create a draft purchase order for a supplier in the signed-in company. Use only when the user asked to create/reorder. Does not approve or send it.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: z.object({ supplier_id: z.string().min(1), items: z.array(itemSchema).min(1).max(50), note: z.string().max(500).optional() }),
    outputSchema: z.object({ purchase_order_id: z.string(), status: z.string(), supplier_id: z.string(), item_count: z.number(), total_cents: z.number() }),
  }, withDatabaseErrors("create purchase order", async (args, caller, ctx) => {
    return forTenant(ctx as never, async (client) => {
      const { rows: suppliers } = await client.query(`SELECT id FROM suppliers WHERE org_id=$1 AND id=$2`, [caller.orgId, args.supplier_id]);
      if (!suppliers[0]) return toolError("Supplier not found in this company.");
      let total = 0;
      const resolved: { product_id: string; quantity: number; unit_cost_cents: number }[] = [];
      for (const item of args.items) {
        const { rows } = await client.query(`SELECT id, unit_cost_cents, supplier_id FROM products WHERE org_id=$1 AND id=$2`, [caller.orgId, item.product_id]);
        const product = rows[0];
        if (!product) return toolError(`Product not found: ${item.product_id}`);
        if (product.supplier_id !== args.supplier_id) return toolError(`Product ${item.product_id} belongs to a different supplier.`);
        total += Number(product.unit_cost_cents) * item.quantity;
        resolved.push({ product_id: item.product_id, quantity: item.quantity, unit_cost_cents: Number(product.unit_cost_cents) });
      }
      const poId = crypto.randomUUID();
      await client.query(
        `INSERT INTO purchase_orders (org_id,id,supplier_id,status,note,created_by) VALUES ($1,$2,$3,'draft',$4,$5)`,
        [caller.orgId, poId, args.supplier_id, args.note ?? "", caller.userId],
      );
      for (const item of resolved) {
        await client.query(
          `INSERT INTO purchase_order_items (org_id,id,purchase_order_id,product_id,quantity,unit_cost_cents) VALUES ($1,$2,$3,$4,$5,$6)`,
          [caller.orgId, crypto.randomUUID(), poId, item.product_id, item.quantity, item.unit_cost_cents],
        );
      }
      return ok({ purchase_order_id: poId, status: "draft", supplier_id: args.supplier_id, item_count: resolved.length, total_cents: total }, `Draft PO created (${resolved.length} items).`);
    }, { write: true });
  }));
}
