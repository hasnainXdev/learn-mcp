import type { McpServer } from "@modelcontextprotocol/server";
import { z, ok, requireManager, withDatabaseErrors } from "./common";
import { recentAudit } from "../security/audit";

export function registerListAuditLogTool(server: McpServer): void {
  server.registerTool("list_audit_log", {
    title: "List audit log",
    description: "List recent tool-call audit rows for the signed-in company. Manager only. Read-only.",
    annotations: { readOnlyHint: true },
    inputSchema: z.object({ limit: z.number().int().min(1).max(50).default(20), before: z.number().int().optional() }),
    outputSchema: z.object({ rows: z.array(z.object({ id: z.number(), actor: z.string(), tool: z.string(), outcome: z.string(), at: z.string() })), next_before: z.number().nullable() }),
  }, withDatabaseErrors("list audit log", async (args, caller, ctx) => {
    const denied = requireManager(caller); if (denied) return denied;
    return ok(await recentAudit(ctx as never, args.limit, args.before));
  }));
}
