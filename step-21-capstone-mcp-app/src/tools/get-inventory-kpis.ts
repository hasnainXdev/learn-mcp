import type { McpServer } from "@modelcontextprotocol/server";
import { z, withDatabaseErrors, forTenant, ok } from "./common";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { KPI_DASHBOARD_URI } from "../widgets/uris";

const outputSchema = z.object({
  product_count: z.number(),
  low_stock_count: z.number(),
  open_purchase_orders: z.number(),
  stock_value_cents: z.number(),
  recent_receipts: z.number(),
});

export function registerGetInventoryKpisTool(server: McpServer): void {
  registerAppTool(server, "get_inventory_kpis", {
    title: "Get inventory KPIs",
    description: "Get inventory dashboard KPIs for the signed-in company: product count, low stock, open POs, stock value, recent receipts. Read-only.",
    annotations: { readOnlyHint: true },
    inputSchema: z.object({}),
    outputSchema,
    _meta: { ui: { resourceUri: KPI_DASHBOARD_URI } },
  }, withDatabaseErrors("get inventory KPIs", async (_args, _caller, ctx) => {
    return forTenant(ctx as never, async (client, caller) => {
      const { rows } = await client.query(
        `SELECT
          (SELECT COUNT(*)::int FROM products WHERE org_id=$1) as product_count,
          (SELECT COUNT(*)::int FROM products WHERE org_id=$1 AND stock_on_hand <= reorder_point) as low_stock_count,
          (SELECT COUNT(*)::int FROM purchase_orders WHERE org_id=$1 AND status IN ('draft','approved')) as open_purchase_orders,
          (SELECT COALESCE(SUM(stock_on_hand * unit_cost_cents),0)::int FROM products WHERE org_id=$1) as stock_value_cents,
          (SELECT COUNT(*)::int FROM stock_movements WHERE org_id=$1 AND kind='receipt' AND occurred_at >= now() - interval '30 days') as recent_receipts`,
        [caller.orgId],
      );
      const kpis = rows[0] ?? { product_count: 0, low_stock_count: 0, open_purchase_orders: 0, stock_value_cents: 0, recent_receipts: 0 };
      return ok({ ...kpis }, `Low stock: ${kpis.low_stock_count}. Open POs: ${kpis.open_purchase_orders}.`);
    });
  }));
}
