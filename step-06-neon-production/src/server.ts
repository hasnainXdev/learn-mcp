import { McpServer } from "@modelcontextprotocol/server";
import { registerAnswerBusinessQuestionTool } from "./tools/answer-business-question";
import { registerCompareDesignsTool } from "./tools/compare-designs";
import { registerCreateOrderTool } from "./tools/create-order";
import { registerDescribeSchemaTool } from "./tools/describe-schema";
import { registerGetSalesSummaryTool } from "./tools/get-sales-summary";
import { registerListCompanyMembersTool } from "./tools/list-company-members";
import { registerListOrdersTool } from "./tools/list-orders";

// The factory createMcpHandler calls on every request. It must return a new
// McpServer each time and keep nothing in module scope: business data lives in
// Neon (see db.ts) and sign-in data in D1, never in the Worker's memory.
export function createServer(): McpServer {
  const server = new McpServer(
    // The title is the human-readable name some clients show for the server.
    { name: "learn-mcp-step-06", title: "Stockroom Sales", version: "0.1.0" },
    {
      // Sent when a client connects. It tells the model what this server is
      // for, so a question about sales is linked to these tools even in a fresh
      // chat where no tool is named. Facts only: how to behave belongs in the
      // tool descriptions.
      instructions:
        "Stockroom's sales assistant. It answers questions about a company's sales (customers, products, orders and revenue) from that company's own database, lists its orders a page at a time, totals sales by month, product or customer, records new orders when asked, explains how that database is organised, and can show how the original flat spreadsheet differs from the normalized design. Amounts are in US dollars. Each person sees only the company they connected to. Company admins can also see who is in their company.",
    },
  );

  registerDescribeSchemaTool(server);
  registerAnswerBusinessQuestionTool(server);
  registerCompareDesignsTool(server);
  registerListOrdersTool(server);
  registerGetSalesSummaryTool(server);
  registerCreateOrderTool(server);
  registerListCompanyMembersTool(server);

  return server;
}
