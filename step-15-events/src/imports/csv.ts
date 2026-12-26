// A small CSV reader for bulk_import_orders. It handles what spreadsheets really
// produce: quoted cells, commas and line breaks inside quotes, "" for a quote inside
// a quoted cell, Windows line endings, and a leading byte-order mark. It does not
// guess delimiters and it never evaluates anything: every cell is plain text.

export function parseCsv(text: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let cell = "";
  let quoted = false;
  let started = false; // true once the current record has any content

  const endCell = () => {
    record.push(cell);
    cell = "";
  };
  const endRecord = () => {
    endCell();
    // A line with nothing on it (a blank line) is skipped, not a record of one empty cell.
    if (!(record.length === 1 && record[0] === "" && !started)) records.push(record);
    record = [];
    started = false;
  };

  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quoted) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
    } else if (ch === '"' && cell === "") {
      quoted = true;
      started = true;
    } else if (ch === ",") {
      started = true;
      endCell();
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && input[i + 1] === "\n") i++;
      endRecord();
    } else {
      started = true;
      cell += ch;
    }
  }
  if (quoted) throw new Error("A quoted cell is never closed: a quote mark (\") opens a cell and no closing one follows.");
  if (started || cell !== "" || record.length > 0) endRecord();
  return records;
}
