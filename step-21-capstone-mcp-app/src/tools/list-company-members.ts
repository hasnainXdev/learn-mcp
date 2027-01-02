import type { McpServer } from "@modelcontextprotocol/server";
import { z, ok, requireManager, withDatabaseErrors } from "./common";
import { listMembers } from "../members";

export function registerListCompanyMembersTool(server: McpServer): void {
  server.registerTool("list_company_members", {
    title: "List company members",
    description: "List members of the signed-in company. Manager only. Read-only.",
    annotations: { readOnlyHint: true },
    inputSchema: z.object({ limit: z.number().int().min(1).max(100).default(50), offset: z.number().int().min(0).default(0) }),
    outputSchema: z.object({ members: z.array(z.object({ member_id: z.string(), name: z.string(), email: z.string(), role: z.string(), joinedAt: z.string() })), total: z.number() }),
  }, withDatabaseErrors("list company members", async (args, caller) => {
    const denied = requireManager(caller); if (denied) return denied;
    const result = await listMembers({ orgId: caller.orgId }, args.limit, args.offset);
    return ok({ total: result.total, members: result.members.map((m) => ({ member_id: m.userId, name: m.name, email: m.email, role: m.role, joinedAt: m.joinedAt })) });
  }));
}
