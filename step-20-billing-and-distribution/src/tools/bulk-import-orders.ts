import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { monthlyLimit } from "../billing/usage";
import { forTenant, withDatabaseErrors } from "../db";
import { enqueueImport } from "../imports/enqueue";
import { MAX_CSV_CHARS, MAX_ROWS, ROWS_PER_MESSAGE, readImportCsv } from "../imports/rows";
import { checkWriteLimit } from "../state/user-object";
import { confirmationInput, confirmationOutput, requireConfirmation } from "../security/confirm";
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
    ...confirmationInput,
  })
  .strict();

const outputSchema = z.object({
  import_id: z.string().optional().describe("Give this to get_import_status to follow the import."),
  rows: z.number().optional().describe("How many rows were queued."),
  batches: z.number().optional().describe("How many queue messages the rows were split into."),
  status: z.literal("queued").optional(),
  ...confirmationOutput,
});

export function registerBulkImportOrdersTool(server: McpServer): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Import orders from a CSV",
      description: `Start importing many orders from CSV text for the signed-in user's company. Use it when the user gives you a CSV (pasted or read from a file) of past or new orders. The header must be customer_name,product_name,quantity and optionally order_date (YYYY-MM-DD, default today); each row becomes one order with one line, charged the product's current list price. Customers and products are matched by exact name (not case sensitive) and must already exist. Up to ${MAX_ROWS} rows and ${MAX_CSV_CHARS} characters: for a bigger file, split it.

This does NOT create the orders itself. It checks the header and size, then queues the rows (${ROWS_PER_MESSAGE} per message) and returns an import_id straight away; the orders are created in the background over the next seconds. Then call get_import_status with the import_id, and keep checking until it says finished: it reports how many rows are done and failed, and why each failed row failed. A bad row never stops the others. If the header or size is wrong nothing is queued and the error lists everything to fix.

Calling it again with the same file imports it AGAIN and creates duplicate orders, so never repeat a call to be safe: check get_import_status instead. It counts as one of the 20 write calls per minute.

Because the orders cannot be removed by this server, the first call only checks the file and answers with a summary and a confirmation_token (or, in a client with forms, asks the user to type the number of rows). Show the summary to the user, and only if they say yes call bulk_import_orders again with exactly the same csv plus the confirmation_token. A confirmation_token can start one import only.`,
      inputSchema,
      outputSchema,
      // It records an import and queues work that adds orders; it changes nothing that exists, and a second call imports again.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    withDatabaseErrors(
      "start the import",
      async (args, caller, ctx) => {
        // Checked first, so a bad file is reported before anyone is asked to confirm it.
        const parsed = readImportCsv(args.csv);
        if (!parsed.ok) {
          return toolError(`Nothing was imported. Fix ${parsed.problems.length === 1 ? "this" : "these"} and call bulk_import_orders again:\n${parsed.problems.map((p) => `- ${p}`).join("\n")}`);
        }
        const { rows } = parsed;
        // Importing adds orders this server cannot remove, so a person confirms first
        // (src/security/confirm.ts). The first call changes nothing and is not a write.
        const gate = await requireConfirmation(args, ctx, {
          tool: "bulk_import_orders",
          summary: `This will import ${rows.length} order row(s) from the CSV into your company. The orders are created in the background and this server has no tool to remove them; importing the same file again creates duplicates. It will use about ${Math.ceil(rows.length / ROWS_PER_MESSAGE) + 1} of this company's ${await monthlyLimit(ctx)} tool calls this month.`,
          word: String(rows.length),
        });
        if (!gate.ok) return gate.reply;
        const limited = await checkWriteLimit(caller);
        if (limited) return limited;
        // The import id comes from the confirmation itself, so one confirmation can start one import:
        // a replay finds the id already recorded (below) and is refused.
        const importId = gate.once;
        const batches = Math.ceil(rows.length / ROWS_PER_MESSAGE);

        // The import is recorded BEFORE anything is queued, so the consumer always finds it.
        const recorded = await forTenant(
          ctx,
          (client) =>
            client.query("INSERT INTO imports (org_id, import_id, user_id, total_rows, batches) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING", [
              caller.orgId,
              importId,
              caller.userId,
              rows.length,
              batches,
            ]),
          { write: true },
        );
        if (recorded.rowCount === 0) {
          return toolError(`This confirmation was already used: import ${importId} was started with it. Call get_import_status to follow it. To import again, start over without a confirmation_token.`);
        }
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
