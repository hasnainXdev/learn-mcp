import { McpServer } from "@modelcontextprotocol/server";
import { registerGetTimeTool } from "./tools/get-time";
import { registerGreetTool } from "./tools/greet";

// The factory createMcpHandler calls on every request. It must return a new
// McpServer each time and keep nothing in module scope.
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "0.1.0" });

  registerGreetTool(server);
  registerGetTimeTool(server);

  return server;
}
