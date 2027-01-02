import type { McpServer } from "@modelcontextprotocol/server";
import { z, ok, requireManager, withDatabaseErrors } from "./common";
import { removeMember } from "../members";
import { refusalToResult } from "../tool-errors";
import { requireConfirmation, confirmationInput } from "../security/confirm";

export function registerRemoveMemberTool(server: McpServer): void {
  server.registerTool("remove_member", {
    title: "Remove member",
    description: "Remove a member from the signed-in company. Manager only. Destructive; requires confirmation.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    inputSchema: z.object({ email: z.string().email(), ...confirmationInput }),
    outputSchema: z.object({ email: z.string().optional(), role: z.string().optional(), confirmation_required: z.boolean().optional(), confirmation_token: z.string().optional(), summary: z.string().optional(), expires_in_seconds: z.number().optional() }),
  }, withDatabaseErrors("remove member", async (args, caller, ctx) => {
    const denied = requireManager(caller); if (denied) return denied;
    const gate = await requireConfirmation(args, ctx as never, { tool: "remove_member", summary: `Remove ${args.email} from this company. They will lose access on their next request.`, word: args.email });
    if (!gate.ok) return gate.reply;
    const result = await removeMember({ orgId: caller.orgId, userId: caller.userId, role: caller.role }, { email: args.email });
    if (!result.ok) return refusalToResult(result);
    return ok({ email: result.email, role: result.role }, `Removed ${result.email}.`);
  }));
}
