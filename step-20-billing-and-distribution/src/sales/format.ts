import type { Cell, Row } from "./questions";

// A small text table, so a model (and a person) can read the answer without
// opening the structured data.
export function textTable(columns: string[], rows: Row[]): string {
  if (rows.length === 0) return "(no rows)";
  const show = (cell: Cell | undefined) => (cell === null || cell === undefined ? "-" : String(cell));
  const lines = [columns.join(" | "), columns.map(() => "---").join(" | ")];
  for (const row of rows) lines.push(columns.map((column) => show(row[column])).join(" | "));
  return lines.join("\n");
}
