import type { McpServer } from "@modelcontextprotocol/server";
import { z, ok, withDatabaseErrors, forTenant } from "./common";
import { toolError } from "../tool-errors";

export function registerReceiveStockTool(server: McpServer): void {
  server.registerTool("receive_stock", {
    title: "Receive stock",
    description: "Record received stock for a product in the signed-in company. Updates on-hand quantity and creates a stock movement. Use when goods arrive.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: z.object({
      product_id: z.string().min(1),
      quantity: z.number().int().min(1).max(100000),
      note: z.string().max(500).optional(),
    }),
    outputSchema: z.object({ movement_id: z.string(), product_id: z.string(), quantity_received: z.number(), stock_on_hand: z.number() }),
  }, withDatabaseErrors("receive stock", async (args, caller, ctx) => {
    return forTenant(ctx as never, async (client) => {
      const movementId = crypto.randomUUID();
      const { rows } = await client.query(`SELECT id, stock_on_hand FROM products WHERE org_id=$1 AND id=$2 FOR UPDATE`, [caller.orgId, args.product_id]);
      if (!rows[0]) return toolError("Product not found in this company.");
      const next = Number(rows[0].stock_on_hand) + args.quantity;
      await client.query(`UPDATE products SET stock_on_hand=$3 WHERE org_id=$1 AND id=$2`, [caller.orgId, args.product_id, next]);
      await client.query(
        `INSERT INTO stock_movements (org_id,id,product_id,kind,quantity,note,actor_user_id) VALUES ($1,$2,$3,'receipt',$4,$5,$6)`,
        [caller.orgId, movementId, args.product_id, args.quantity, args.note ?? "", caller.userId],
      );
      return ok({ movement_id: movementId, product_id: args.product_id, quantity_received: args.quantity, stock_on_hand: next }, `Received ${args.quantity} units.`);
    }, { write: true });
  }));
}
