import { z } from "zod";
import { dateSchema } from "../sales/filters";
import { checkOrderInput, today } from "../sales/order-check";
import { parseCsv } from "./csv";

// The shape of an import, shared by the tool that starts it (producer) and the queue
// consumer that finishes it. One CSV row is one order with one line.

// Limits that keep one import small enough to travel through the model's context
// (the CSV is text inside the tool call) and through the queue.
export const MAX_CSV_CHARS = 200_000;
export const MAX_ROWS = 2_000;
// The README's batch size: 50 rows per queue message.
export const ROWS_PER_MESSAGE = 50;

export const REQUIRED_COLUMNS = ["customer_name", "product_name", "quantity"] as const;
export const OPTIONAL_COLUMNS = ["order_date"] as const;
const ALL_COLUMNS: readonly string[] = [...REQUIRED_COLUMNS, ...OPTIONAL_COLUMNS];

// A row as it travels on the queue: the cells as TEXT, exactly as the file had them.
// The consumer checks them; the producer only splits. `problem` is set when the row
// could not even be split into columns (wrong number of cells).
export const queuedRowSchema = z.object({
  row_no: z.number().int().min(1).max(MAX_ROWS),
  customer_name: z.string().max(500),
  product_name: z.string().max(500),
  quantity: z.string().max(50),
  order_date: z.string().max(50),
  problem: z.string().max(300).optional(),
});
export type QueuedRow = z.infer<typeof queuedRowSchema>;

export type ParsedImport = { ok: true; rows: QueuedRow[] } | { ok: false; problems: string[] };

// Reads the header and splits the file into rows. Every problem with the FILE (not with
// one row) is reported at once, so one retry fixes them all.
export function readImportCsv(csv: string): ParsedImport {
  if (csv.length > MAX_CSV_CHARS) {
    return {
      ok: false,
      problems: [`The CSV is ${csv.length} characters; the limit is ${MAX_CSV_CHARS}. Split it into smaller files and import them one at a time.`],
    };
  }
  let records: string[][];
  try {
    records = parseCsv(csv);
  } catch (error) {
    return { ok: false, problems: [error instanceof Error ? error.message : "The CSV could not be read."] };
  }
  if (records.length === 0) return { ok: false, problems: ["The CSV is empty. The first line must be the header: customer_name,product_name,quantity,order_date."] };

  const header = records[0].map((name) => name.trim().toLowerCase());
  const problems: string[] = [];
  const missing = REQUIRED_COLUMNS.filter((name) => !header.includes(name));
  if (missing.length > 0) problems.push(`The header is missing: ${missing.join(", ")}. The first line must name the columns, for example customer_name,product_name,quantity,order_date.`);
  const unknown = header.filter((name) => !ALL_COLUMNS.includes(name));
  if (unknown.length > 0) problems.push(`The header has columns this import does not know: ${unknown.map((n) => `"${n}"`).join(", ")}. The columns are ${ALL_COLUMNS.join(", ")}; a price is never imported (each line is charged the product's current list price).`);
  const repeated = header.filter((name, index) => header.indexOf(name) !== index);
  if (repeated.length > 0) problems.push(`The header repeats: ${[...new Set(repeated)].join(", ")}.`);
  const dataRows = records.slice(1);
  if (problems.length === 0 && dataRows.length === 0) problems.push("The CSV has a header but no rows.");
  if (dataRows.length > MAX_ROWS) problems.push(`The CSV has ${dataRows.length} rows; the limit is ${MAX_ROWS}. Split it into smaller files.`);
  if (problems.length > 0) return { ok: false, problems };

  const at = (cells: string[], name: string) => (cells[header.indexOf(name)] ?? "").trim();
  const rows = dataRows.map((cells, index): QueuedRow => {
    const row: QueuedRow = {
      row_no: index + 1,
      customer_name: at(cells, "customer_name").slice(0, 500),
      product_name: at(cells, "product_name").slice(0, 500),
      quantity: at(cells, "quantity").slice(0, 50),
      order_date: at(cells, "order_date").slice(0, 50),
    };
    if (cells.length !== header.length) row.problem = `This row has ${cells.length} cells but the header has ${header.length}.`;
    return row;
  });
  return { ok: true, rows };
}

export function batchesOf<T>(items: T[], size = ROWS_PER_MESSAGE): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// The consumer's check of ONE row. Returns the order to create, or the reason it cannot be.
export type RowCheck =
  | { ok: true; order: { customer_name: string; order_date: string; items: { product_name: string; quantity: number }[] } }
  | { ok: false; reason: string };

export function checkRow(row: QueuedRow): RowCheck {
  if (row.problem) return { ok: false, reason: row.problem };
  const problems: string[] = [];
  if (row.customer_name === "") problems.push("customer_name is empty.");
  else if (row.customer_name.length > 100) problems.push("customer_name is too long (100 characters at most).");
  if (row.product_name === "") problems.push("product_name is empty.");
  else if (row.product_name.length > 100) problems.push("product_name is too long (100 characters at most).");

  const quantity = /^\d{1,4}$/.test(row.quantity) ? Number(row.quantity) : NaN;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) problems.push(`quantity "${row.quantity}" must be a whole number from 1 to 1000.`);

  let orderDate = today();
  if (row.order_date !== "") {
    const parsed = dateSchema.safeParse(row.order_date);
    if (!parsed.success) problems.push(`order_date "${row.order_date}" must be a real day written YYYY-MM-DD.`);
    else {
      orderDate = parsed.data;
      problems.push(...checkOrderInput({ customer_name: "x", order_date: orderDate, items: [{ product_name: "x" }] }));
    }
  }
  if (problems.length > 0) return { ok: false, reason: problems.join(" ").slice(0, 400) };
  return { ok: true, order: { customer_name: row.customer_name, order_date: orderDate, items: [{ product_name: row.product_name, quantity }] } };
}
