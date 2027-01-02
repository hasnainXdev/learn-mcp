import type { McpServer } from "@modelcontextprotocol/server";
import { z, withDatabaseErrors, forTenant, ok } from "./common";
import { STOCK_TABLE_URI } from "../widgets/uris";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";

const outputSchema = z.object({
  products: z.array(z.object({
    id: z.string(), sku: z.string(), name: z.string(), category: z.string(), supplier: z.string(),
    unit_cost_cents: z.number(), reorder_point: z.number(), stock_on_hand: z.number(), unit: z.string(),
  })),
});

export function registerListProductsTool(server: McpServer): void {
  registerAppTool(server, "list_products", {
    title: "List products",
    description: "List products and stock levels for the signed-in company. Use for inventory checks, low stock, and before reordering. Read-only.",
    annotations: { readOnlyHint: true },
    inputSchema: z.object({
      low_stock_only: z.boolean().optional().describe("If true, return only products at or below reorder point."),
      limit: z.number().int().min(1).max(100).default(50),
    }),
    outputSchema,
    _meta: { ui: { resourceUri: STOCK_TABLE_URI } },
  }, withDatabaseErrors("list products", async (args, _caller, ctx) => {
    return forTenant(ctx as never, async (client, caller) => {
      const { rows } = await client.query(
        `SELECT p.id, p.sku, p.name, c.name as category, s.name as supplier, p.unit_cost_cents, p.reorder_point, p.stock_on_hand, p.unit
           FROM products p
           JOIN categories c ON c.org_id=p.org_id AND c.id=p.category_id
           JOIN suppliers s ON s.org_id=p.org_id AND s.id=p.supplier_id
          WHERE p.org_id=$1 ${args.low_stock_only ? "AND p.stock_on_hand <= p.reorder_point" : ""}
          ORDER BY (p.stock_on_hand <= p.reorder_point) DESC, p.name
          LIMIT $2`,
        [caller.orgId, args.limit],
      );
      return ok({ products: rows }, rows.length ? `Found ${rows.length} products.` : "No products found.");
    });
  }));
}
