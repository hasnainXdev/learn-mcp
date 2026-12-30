import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { dashboardHtml, orderFormHtml, ordersTableHtml, salesChartHtml, taskStatusHtml } from "./built";
import { DASHBOARD_URI, ORDER_FORM_URI, ORDERS_TABLE_URI, SALES_CHART_URI, TASK_STATUS_URI } from "./uris";

// Each screen is one self-contained HTML page (React and the ext-apps code are
// bundled INTO it by `npm run build:widgets`), because the sandbox the host puts
// it in allows no outside scripts. The pages hold no data and no secrets: they
// draw whatever the tool result hands them, so they are the same for every
// company and safe for the host to cache.
//
// No csp is declared on purpose: the default blocks every outside address, and a
// widget here never needs one. It reaches the server only through the host
// (app.callServerTool), which keeps the signed-in user's token and company.
const WIDGETS = [
  { name: "Orders table", uri: ORDERS_TABLE_URI, html: ordersTableHtml, description: "A table of orders with paging, shown when someone asks to see orders." },
  { name: "Sales chart", uri: SALES_CHART_URI, html: salesChartHtml, description: "A bar chart of sales by month, product or customer." },
  { name: "Task status", uri: TASK_STATUS_URI, html: taskStatusHtml, description: "Progress of a sales report task, then the finished report." },
  { name: "Dashboard", uri: DASHBOARD_URI, html: dashboardHtml, description: "A dashboard composed of headline numbers, charts, tables and status lists, chosen by what the user asked." },
  { name: "Order form", uri: ORDER_FORM_URI, html: orderFormHtml, description: "A form that records a new order." },
] as const;

export function registerWidgetResources(server: McpServer): void {
  for (const widget of WIDGETS) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      { description: widget.description, mimeType: RESOURCE_MIME_TYPE },
      async () => ({
        contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: widget.html, _meta: { ui: { prefersBorder: false } } }],
      }),
    );
  }
}
