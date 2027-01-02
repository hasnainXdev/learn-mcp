import type { McpServer } from "@modelcontextprotocol/server";
import { z, ok, requireManager, withDatabaseErrors } from "./common";
import { inviteMember } from "../members";
import { refusalToResult } from "../tool-errors";

export function registerInviteMemberTool(server: McpServer): void {
  server.registerTool("invite_member", {
    title: "Invite member",
    description: "Invite a person to the signed-in company by email. Manager only.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: z.object({ email: z.string().email(), role: z.enum(["staff", "manager"]) }),
    outputSchema: z.object({ invitationId: z.string(), email: z.string(), role: z.string(), expiresAt: z.string(), reused: z.boolean() }),
  }, withDatabaseErrors("invite member", async (args, caller) => {
    const denied = requireManager(caller); if (denied) return denied;
    const result = await inviteMember({ orgId: caller.orgId, userId: caller.userId, role: caller.role }, args);
    if (!result.ok) return refusalToResult(result);
    const { ok: _ok, ...rest } = result;
    return ok(rest, result.reused ? "Existing invitation reused." : "Invitation created.");
  }));
}
