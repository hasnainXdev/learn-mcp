import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. The handler holds no request data:
// on every request it calls createServer to build a fresh McpServer, so
// nothing about one request can leak into another.
const handler = createMcpHandler(createServer, { route: "/mcp" });

// Export an object with fetch, never the handler itself: Wrangler treats a
// function as the default export as a WorkerEntrypoint class.
export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
