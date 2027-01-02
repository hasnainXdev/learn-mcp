import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { KPI_DASHBOARD_URI, PO_CARD_URI, REORDER_FORM_URI, STOCK_TABLE_URI } from "./uris";
import { kpiDashboardHtml, poCardHtml, reorderFormHtml, stockTableHtml } from "./built";

export function registerWidgetResources(server: McpServer): void {
  registerAppResource(server, "stock_table_widget", STOCK_TABLE_URI, { description: "Stock levels table" }, async () => ({
    contents: [{ uri: STOCK_TABLE_URI, mimeType: RESOURCE_MIME_TYPE, text: stockTableHtml, _meta: { ui: { csp: { connectDomains: [] } } } }],
  }));
  registerAppResource(server, "reorder_form_widget", REORDER_FORM_URI, { description: "Reorder form" }, async () => ({
    contents: [{ uri: REORDER_FORM_URI, mimeType: RESOURCE_MIME_TYPE, text: reorderFormHtml, _meta: { ui: { csp: { connectDomains: [] } } } }],
  }));
  registerAppResource(server, "po_card_widget", PO_CARD_URI, { description: "Purchase order card" }, async () => ({
    contents: [{ uri: PO_CARD_URI, mimeType: RESOURCE_MIME_TYPE, text: poCardHtml, _meta: { ui: { csp: { connectDomains: [] } } } }],
  }));
  registerAppResource(server, "kpi_dashboard_widget", KPI_DASHBOARD_URI, { description: "Inventory KPI dashboard" }, async () => ({
    contents: [{ uri: KPI_DASHBOARD_URI, mimeType: RESOURCE_MIME_TYPE, text: kpiDashboardHtml, _meta: { ui: { csp: { connectDomains: [] } } } }],
  }));
}
