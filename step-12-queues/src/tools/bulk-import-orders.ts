import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, withDatabaseErrors } from "../db";
import { enqueueImport } from "../imports/enqueue";
import { MAX_CSV_CHARS, MAX_ROWS, ROWS_PER_MESSAGE, readImportCsv } from "../imports/rows";
import { checkWriteLimit } from "../state/user-object";
import { toolError } from "../tool-errors";

// The producer. It checks the file's header and size, records the import, puts the rows
// on the queue and returns AT ONCE with an import id. The orders themselves are created
// later, by the queue consumer (src/imports/consumer.ts). Nothing the file says can name
// a company or a price: the company and person come from the verified token.
const inputSchema = z
  .object({
    csv: z
      .string()
      .min(1, "csv cannot be empty.")
      .max(MAX_CSV_CHARS, `csv is too long: ${MAX_CSV_CHARS} characters at most. Split the file and import it in parts.`)
      .describe(
        `The CSV text itself, not a file name. The first line is the header with the columns customer_name, product_name, quantity and (optional) order_date as YYYY-MM-DD. Each following line is one order with one product line. Up to ${MAX_ROWS} rows and ${MAX_CSV_CHARS} characters.`,
      ),
  })
  .strict();

const outputSchema = z.object({
  import_id: z.string().describe("Give this to get_import_status to follow the import."),
  rows: z.number().describe("How many rows were queued."),
  batches: z.number().describe("How many queue messages the rows were split into."),
  status: z.literal("queued"),
});

export function registerBulkImportOrdersTool(server: McpServer): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Import orders from a CSV",
      description: `Start importing many orders from CSV text for the signed-in user's company. Use it when the user gives you a CSV (pasted or read from a file) of past or new orders. The header must be customer_name,product_name,quantity and optionally order_date (YYYY-MM-DD, default today); each row becomes one order with one line, charged the product's current list price. Customers and products are matched by exact name (not case sensitive) and must already exist. Up to ${MAX_ROWS} rows and ${MAX_CSV_CHARS} characters: for a bigger file, split it.

This does NOT create the orders itself. It checks the header and size, then queues the rows (${ROWS_PER_MESSAGE} per message) and returns an import_id straight away; the orders are created in the background over the next seconds. Then call get_import_status with the import_id, and keep checking until it says finished: it reports how many rows are done and failed, and why each failed row failed. A bad row never stops the others. If the header or size is wrong nothing is queued and the error lists everything to fix.

Calling it again with the same file imports it AGAIN and creates duplicate orders, so never repeat a call to be safe: check get_import_status instead. It counts as one of the 20 write calls per minute.`,
      inputSchema,
      outputSchema,
      // It records an import and queues work that adds orders; it changes nothing that exists, and a second call imports again.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    withDatabaseErrors(
      "start the import",
      async (args, caller, ctx) => {
        const limited = await checkWriteLimit(caller);
        if (limited) return limited;
        const parsed = readImportCsv(args.csv);
        if (!parsed.ok) {
          return toolError(`Nothing was imported. Fix ${parsed.problems.length === 1 ? "this" : "these"} and call bulk_import_orders again:\n${parsed.problems.map((p) => `- ${p}`).join("\n")}`);
        }
        const { rows } = parsed;
        const importId = crypto.randomUUID();
        const batches = Math.ceil(rows.length / ROWS_PER_MESSAGE);

        // The import is recorded BEFORE anything is queued, so the consumer always finds it.
        await forTenant(
          ctx,
          (client) =>
            client.query("INSERT INTO imports (org_id, import_id, user_id, total_rows, batches) VALUES ($1, $2, $3, $4, $5)", [
              caller.orgId,
              importId,
              caller.userId,
              rows.length,
              batches,
            ]),
          { write: true },
        );
        try {
          await enqueueImport(caller, importId, rows);
        } catch {
          // Some messages may already be queued; the consumer refuses a refused import, so they write nothing.
          await forTenant(ctx, (client) => client.query("UPDATE imports SET refused_reason = $3 WHERE org_id = $1 AND import_id = $2", [caller.orgId, importId, "The rows could not be put on the queue."]), { write: true });
          return toolError("Nothing was imported: the rows could not be put on the queue. Try bulk_import_orders again in a moment.");
        }

        return {
          content: [
            {
              type: "text" as const,
              text: `Import ${importId} started: ${rows.length} row(s) queued in ${batches} batch(es). The orders are created in the background. Call get_import_status with this import_id until it says finished.`,
            },
          ],
          structuredContent: { import_id: importId, rows: rows.length, batches, status: "queued" as const },
        };
      },
      "Do not call bulk_import_orders again yet: the import may have started. Call get_import_status (with no import_id) to list your recent imports first.",
    ),
  );
}
