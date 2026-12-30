import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withDatabaseErrors } from "../db";
import { recentAudit } from "../security/audit";
import { forbidden } from "../tool-errors";

// The audit log (migration 0019) as a tool, for company admins: who called which tool, when, and
// how it ended. It holds no arguments and no results, so there is nothing private in it to leak.
const inputSchema = z
  .object({
    limit: z.number().int().min(1).max(100).optional().describe("How many rows at most. Default 20."),
    before: z.number().int().min(1).optional().describe("A next_before value from the previous page: return the rows older than it."),
  })
  .strict();

const outputSchema = z.object({
  entries: z.array(
    z.object({
      id: z.number(),
      user: z.string().describe("The user id of the caller."),
      tool: z.string(),
      outcome: z.enum(["ok", "pending", "error", "denied", "limited", "failed"]),
      at: z.string().describe("UTC time of the call."),
    }),
  ),
  next_before: z.number().nullable().describe("Pass this as before to get the next, older page; null when there are no more."),
});

export function registerListAuditLogTool(server: McpServer): void {
  server.registerTool(
    "list_audit_log",
    {
      title: "List the audit log",
      description:
        "Show who in the signed-in user's company called which tool, when, and how it ended (ok, pending a confirmation, error, denied by role, limited by the rate limit, or failed), newest first, a page at a time. Only company admins may use it: a member gets a Forbidden (403) error. It records the user id, tool name and time only, never what was asked or answered. Use it when an admin asks who did something or whether a refused call was attempted. Reading it changes nothing.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withDatabaseErrors("read the audit log", async (args, caller, ctx) => {
      // The gate in guard.ts already requires the admin scope; this is the second, independent check.
      if (caller.role !== "admin") return forbidden("only company admins can read the audit log. You are a member of this company. Ask an admin.");
      const page = await recentAudit(ctx, args.limit ?? 20, args.before);
      const lines = page.rows.map((r) => `- ${r.at} ${r.user_id} ${r.tool}: ${r.outcome}`);
      const text = page.rows.length === 0 ? "The audit log is empty." : `${page.rows.length} call(s), newest first:\n${lines.join("\n")}${page.next_before !== null ? `\nMore: pass before=${page.next_before}.` : ""}`;
      return { content: [{ type: "text" as const, text }], structuredContent: { entries: page.rows.map(({ user_id, ...rest }) => ({ ...rest, user: user_id })), next_before: page.next_before } };
    }),
  );
}
