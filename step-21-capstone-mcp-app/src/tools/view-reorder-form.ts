import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z, withDatabaseErrors, forTenant, ok } from "./common";
import { REORDER_FORM_URI } from "../widgets/uris";

export function registerViewReorderFormTool(server: McpServer): void {
  registerAppTool(server, "view_reorder_form", {
    title: "View reorder form",
    description: "Show a reorder form prefilled with low-stock products for the signed-in company. Use when the user wants to reorder or restock. Read-only.",
    annotations: { readOnlyHint: true },
    inputSchema: z.object({}),
    outputSchema: z.object({ products: z.array(z.object({ id: z.string(), name: z.string(), sku: z.string(), supplier_id: z.string(), supplier_name: z.string(), stock_on_hand: z.number(), reorder_point: z.number(), suggested_quantity: z.number(), unit_cost_cents: z.number() })) }),
    _meta: { ui: { resourceUri: REORDER_FORM_URI } },
  }, withDatabaseErrors("view reorder form", async (_args, _caller, ctx) => {
    return forTenant(ctx as never, async (client, caller) => {
      const { rows } = await client.query(
        `SELECT p.id, p.name, p.sku, p.supplier_id, s.name as supplier_name, p.stock_on_hand, p.reorder_point,
                GREATEST(p.reorder_point * 2 - p.stock_on_hand, p.reorder_point, 1)::int as suggested_quantity,
                p.unit_cost_cents
           FROM products p JOIN suppliers s ON s.org_id=p.org_id AND s.id=p.supplier_id
          WHERE p.org_id=$1 AND p.stock_on_hand <= p.reorder_point
          ORDER BY p.stock_on_hand ASC, p.name ASC`,
        [caller.orgId],
      );
      return ok({ products: rows }, rows.length ? `${rows.length} products need reorder.` : "No products are below reorder point.");
    });
  }));
}
