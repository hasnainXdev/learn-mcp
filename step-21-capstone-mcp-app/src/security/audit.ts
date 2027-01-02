import { forTenant } from "../db";
import type { HasAuthInfo, Identity } from "../identity";
import { logFailure } from "../log";

// The audit log of tool calls (migration 0019): who, which tool, when, how it ended. Never the
// arguments or the result. Writing it must never break the call it records, so a failure here
// is logged (the kind of failure, no data) and swallowed.

export type Outcome = "ok" | "pending" | "error" | "denied" | "limited" | "failed";

export async function recordAudit(ctx: HasAuthInfo, caller: Identity, tool: string, outcome: Outcome): Promise<void> {
  try {
    await forTenant(
      ctx,
      (client) =>
        client.query("INSERT INTO audit_log (org_id, user_id, tool, outcome, request_id) VALUES ($1, $2, $3, $4, $5)", [
          caller.orgId,
          caller.userId,
          tool,
          outcome,
          caller.requestId,
        ]),
      { write: true },
    );
  } catch (error) {
    logFailure("audit: could not record a tool call", error);
  }
}

// How a finished call ended, read from its result. The refusals are recognised by the text the
// helpers in tool-errors.ts and state/user-object.ts start them with.
export function outcomeOf(result: unknown): Outcome {
  const r = result as { isError?: boolean; resultType?: string; structuredContent?: { confirmation_required?: boolean }; content?: Array<{ type?: string; text?: string }> } | undefined;
  // Nothing was done yet: the tool asked the person to confirm first (either route, see confirm.ts).
  if (r?.resultType === "input_required" || r?.structuredContent?.confirmation_required === true) return "pending";
  if (!r?.isError) return "ok";
  const first = r.content?.[0]?.text ?? "";
  if (first.startsWith("Forbidden (403)")) return "denied";
  if (first.startsWith("Rate limit reached")) return "limited";
  return "error";
}

export interface AuditRow {
  id: number;
  actor: string;
  tool: string;
  outcome: Outcome;
  at: string;
}

// The newest rows first, a page at a time. `before` is the id of the last row of the previous page.
export async function recentAudit(ctx: HasAuthInfo, limit: number, before?: number): Promise<{ rows: AuditRow[]; next_before: number | null }> {
  return forTenant(ctx, async (client, caller) => {
    const { rows } = await client.query<AuditRow>(
      `SELECT id::int AS id, user_id AS actor, tool, outcome, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at
         FROM audit_log
        WHERE org_id = $1 AND ($2::bigint IS NULL OR id < $2)
        ORDER BY audit_log.id DESC
        LIMIT $3`,
      [caller.orgId, before ?? null, limit + 1],
    );
    const page = rows.slice(0, limit);
    return { rows: page, next_before: rows.length > limit ? page[page.length - 1].id : null };
  });
}
