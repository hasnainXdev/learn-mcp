import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, withDatabaseErrors } from "../db";
import { toolError } from "../tool-errors";

const FAILED_SHOWN = 10;
const REASONS_SHOWN = 5;
const RECENT = 5;

// Only the signed-in person's own imports: every query filters on the verified user as well
// as the company (which row-level security already enforces).
const inputSchema = z
  .object({
    import_id: z
      .string()
      .trim()
      .regex(/^[0-9a-f-]{36}$/, "import_id is the id bulk_import_orders returned, for example 3f2b8c1e-1c52-4d3a-9b53-0c6f1f2a7e11.")
      .optional()
      .describe("The import to check, as returned by bulk_import_orders. Leave it out to list your most recent imports."),
  })
  .strict();

const statusSchema = z.object({
  import_id: z.string(),
  total_rows: z.number(),
  done: z.number().describe("Rows saved as orders."),
  failed: z.number().describe("Rows that could not be imported, each with a reason."),
  not_imported: z.number().describe("Rows with no outcome. For a finished import this is only ever more than 0 when it was refused."),
  finished: z.boolean().describe("True when every row has an outcome, or the import was refused. Keep checking until it is true."),
  refused_reason: z.string().optional().describe("Present when the import was stopped, with why."),
  failed_rows: z.array(z.object({ row: z.number().describe("The data row, counting from 1 after the header."), reason: z.string() })).describe(`The first ${FAILED_SHOWN} failed rows.`),
  failure_reasons: z.array(z.object({ reason: z.string(), count: z.number() })).describe(`The most common failure reasons (at most ${REASONS_SHOWN}) with how many rows each affected.`),
});

const outputSchema = z.object({ import: statusSchema.optional(), recent: z.array(statusSchema.omit({ failed_rows: true, failure_reasons: true })).optional() });

interface Counts {
  import_id: string;
  total_rows: number;
  refused_reason: string | null;
  done: number;
  failed: number;
}

const COUNTS_SQL = `
  SELECT i.import_id, i.total_rows, i.refused_reason,
         count(r.*) FILTER (WHERE r.outcome = 'done')::int   AS done,
         count(r.*) FILTER (WHERE r.outcome = 'failed')::int AS failed
    FROM imports i LEFT JOIN import_rows r ON r.org_id = i.org_id AND r.import_id = i.import_id
   WHERE i.org_id = $1 AND i.user_id = $2`;

function summarize(c: Counts) {
  const recorded = c.done + c.failed;
  return {
    import_id: c.import_id,
    total_rows: c.total_rows,
    done: c.done,
    failed: c.failed,
    not_imported: c.total_rows - recorded,
    finished: c.refused_reason !== null || recorded >= c.total_rows,
    ...(c.refused_reason === null ? {} : { refused_reason: c.refused_reason }),
  };
}

export function registerGetImportStatusTool(server: McpServer): void {
  server.registerTool(
    "get_import_status",
    {
      title: "Check an order import",
      description: `Report on an order import the signed-in user started with bulk_import_orders: how many rows are done, how many failed, whether it is finished, and why rows failed (the first ${FAILED_SHOWN} failed rows and the most common reasons, so the answer stays short). Give the import_id; with none, it lists the user's ${RECENT} most recent imports. The import runs in the background, so right after starting it the counts are still rising: if finished is false, wait a few seconds and call this again, and tell the user how far it is. A refused import was stopped because its owner is no longer allowed to import orders; the orders already saved stay. You only ever see your own imports; any other id is "not found". Reading it changes nothing.`,
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withDatabaseErrors("read the import status", async (args, caller, ctx) => {
      return forTenant(ctx, async (client) => {
        if (args.import_id === undefined) {
          const { rows } = await client.query<Counts>(`${COUNTS_SQL} GROUP BY i.org_id, i.import_id ORDER BY i.created_at DESC LIMIT ${RECENT}`, [caller.orgId, caller.userId]);
          const recent = rows.map(summarize);
          const text = recent.length === 0
            ? "You have not started any imports. Use bulk_import_orders."
            : `Your ${recent.length} most recent import(s), newest first:\n${recent.map((r) => `- ${r.import_id}: ${r.done} done, ${r.failed} failed of ${r.total_rows}${r.finished ? (r.refused_reason ? " (refused)" : " (finished)") : " (still running)"}`).join("\n")}`;
          return { content: [{ type: "text" as const, text }], structuredContent: { recent } };
        }

        const { rows } = await client.query<Counts>(`${COUNTS_SQL} AND i.import_id = $3 GROUP BY i.org_id, i.import_id`, [caller.orgId, caller.userId, args.import_id]);
        if (rows.length === 0) return toolError("No import with that import_id among yours. Call get_import_status with no import_id to list your recent imports.");

        const failedRows = (
          await client.query<{ row: number; reason: string }>(
            "SELECT row_no AS row, reason FROM import_rows WHERE org_id = $1 AND import_id = $2 AND outcome = 'failed' ORDER BY row_no LIMIT $3",
            [caller.orgId, args.import_id, FAILED_SHOWN],
          )
        ).rows;
        const reasons = (
          await client.query<{ reason: string; count: number }>(
            `SELECT reason, count(*)::int AS count FROM import_rows
              WHERE org_id = $1 AND import_id = $2 AND outcome = 'failed'
              GROUP BY reason ORDER BY count(*) DESC, reason LIMIT ${REASONS_SHOWN}`,
            [caller.orgId, args.import_id],
          )
        ).rows;

        const status = { ...summarize(rows[0]), failed_rows: failedRows, failure_reasons: reasons };
        const lines = [
          `Import ${status.import_id}: ${status.done} of ${status.total_rows} rows saved as orders, ${status.failed} failed${status.not_imported > 0 ? `, ${status.not_imported} without an outcome yet` : ""}. ${
            status.refused_reason ? `REFUSED: ${status.refused_reason}` : status.finished ? "Finished." : "Still running: check again in a few seconds."
          }`,
        ];
        if (failedRows.length > 0) {
          lines.push(`Failed rows (${failedRows.length} of ${status.failed} shown):`);
          for (const r of failedRows) lines.push(`- row ${r.row}: ${r.reason}`);
          if (status.failed > failedRows.length) lines.push(`Most common reasons: ${reasons.map((r) => `"${r.reason}" (${r.count})`).join("; ")}.`);
        }
        return { content: [{ type: "text" as const, text: lines.join("\n") }], structuredContent: { import: status } };
      });
    }),
  );
}
