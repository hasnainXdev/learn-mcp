import type { McpServer } from "@modelcontextprotocol/server";
import { z, withDatabaseErrors, forTenant, ok } from "./common";

const outputSchema = z.object({
  movements: z.array(z.object({
    id: z.string(), product_name: z.string(), sku: z.string(), kind: z.string(),
    quantity: z.number(), note: z.string(), occurred_at: z.string(),
  })),
});

export function registerListStockMovementsTool(server: McpServer): void {
  server.registerTool("list_stock_movements", {
    title: "List stock movements",
    description: "List recent stock receipts, issues, and adjustments for the signed-in company. Read-only.",
    annotations: { readOnlyHint: true },
    inputSchema: z.object({ limit: z.number().int().min(1).max(100).default(20) }),
    outputSchema,
  }, withDatabaseErrors("list stock movements", async (args, _caller, ctx) => {
    return forTenant(ctx as never, async (client, caller) => {
      const { rows } = await client.query(
        `SELECT m.id, p.name as product_name, p.sku, m.kind, m.quantity, m.note, to_char(m.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') as occurred_at
           FROM stock_movements m JOIN products p ON p.org_id=m.org_id AND p.id=m.product_id
          WHERE m.org_id=$1 ORDER BY m.occurred_at DESC, m.id DESC LIMIT $2`,
        [caller.orgId, args.limit],
      );
      return ok({ movements: rows }, `${rows.length} stock movements.`);
    });
  }));
}
