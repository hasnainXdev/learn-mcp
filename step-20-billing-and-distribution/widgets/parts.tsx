import { money } from "./shared";

// THE WIDGET LIBRARY: four small, separate parts with the same props style, which the dashboard
// composes. Each draws only what it is handed, as text (React escapes it), so a customer name that
// holds markup or an instruction is shown as plain words. They take the host's colours from styles.css.

export type Format = "text" | "money" | "number";

export function fmt(value: string | number, format: Format): string {
  if (typeof value === "string") return value;
  if (format === "money") return money(value);
  return new Intl.NumberFormat("en-US").format(value);
}

export interface KpiItem {
  label: string;
  value: number;
  format: "money" | "number";
  previous?: number;
  change_pct?: number;
}
export function KpiCard({ title, items, note }: { title: string; items: KpiItem[]; note?: string }) {
  return (
    <section className="panel" aria-label={title}>
      <h2>{title}</h2>
      <ul className="kpis">
        {items.map((item) => (
          <li key={item.label}>
            <span className="kpi-label">{item.label}</span>
            <span className="kpi-value">{fmt(item.value, item.format)}</span>
            {item.change_pct !== undefined ? (
              <span className={item.change_pct >= 0 ? "delta up" : "delta down"} title={item.previous !== undefined ? `Before: ${fmt(item.previous, item.format)}` : undefined}>
                {item.change_pct >= 0 ? "▲" : "▼"} {Math.abs(item.change_pct)}%
              </span>
            ) : item.previous !== undefined ? (
              <span className="delta">before: {fmt(item.previous, item.format)}</span>
            ) : null}
          </li>
        ))}
      </ul>
      {note && <p className="note">{note}</p>}
    </section>
  );
}

export interface Bar {
  label: string;
  value: number;
  estimate?: boolean;
}
// "2026-03" -> "Mar 26": short enough to sit under a column.
function shortMonth(label: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(label);
  if (!match) return label;
  const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${names[Number(match[2]) - 1] ?? match[2]} ${match[1].slice(2)}`;
}
export function BarChart({ title, orientation, format, series, note }: { title: string; orientation: "columns" | "rows"; format: "money" | "number"; series: Bar[]; note?: string }) {
  const max = Math.max(1, ...series.map((b) => b.value));
  return (
    <section className="panel" aria-label={title}>
      <h2>{title}</h2>
      {series.length === 0 ? (
        <p className="note">Nothing to chart for this period.</p>
      ) : orientation === "columns" ? (
        <ol className="columns" aria-label={title}>
          {series.map((b) => (
            <li key={b.label} title={`${shortMonth(b.label)}: ${fmt(b.value, format)}${b.estimate ? " (estimate)" : ""}`}>
              <span className="value">{fmt(Math.round(b.value), format)}</span>
              <span className={b.estimate ? "column estimate" : "column"} style={{ height: `${Math.max(2, (b.value / max) * 100)}%` }} />
              <span className="tick">{shortMonth(b.label)}{b.estimate ? "*" : ""}</span>
            </li>
          ))}
        </ol>
      ) : (
        <ol className="rows" aria-label={title}>
          {series.map((b) => (
            <li key={b.label}>
              <span className="name" title={b.label}>{b.label}</span>
              <span className="track"><span className="fill" style={{ width: `${Math.max(1, (b.value / max) * 100)}%` }} /></span>
              <span className="value">{fmt(b.value, format)}</span>
            </li>
          ))}
        </ol>
      )}
      {series.some((b) => b.estimate) && <p className="note">* an estimate, not an actual figure.</p>}
      {note && <p className="note">{note}</p>}
    </section>
  );
}

export function DataTable({ title, columns, formats, rows, note }: { title: string; columns: string[]; formats: Format[]; rows: (string | number)[][]; note?: string }) {
  return (
    <section className="panel" aria-label={title}>
      <h2>{title}</h2>
      {rows.length === 0 ? (
        <p className="note">No rows.</p>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>{columns.map((c, i) => <th key={c} scope="col" className={formats[i] === "text" ? undefined : "num"}>{c}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((row, r) => (
                <tr key={r}>{row.map((cell, i) => <td key={i} className={formats[i] === "text" ? undefined : "num"}>{fmt(cell, formats[i] ?? "text")}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {note && <p className="note">{note}</p>}
    </section>
  );
}

export interface StatusItem {
  title: string;
  detail: string;
  state: "done" | "working" | "waiting" | "failed" | "info";
  progress?: number;
}
const STATE_WORDS: Record<StatusItem["state"], string> = { done: "done", working: "working", waiting: "waiting", failed: "failed", info: "note" };
export function StatusList({ title, items, empty, note }: { title: string; items: StatusItem[]; empty?: string; note?: string }) {
  return (
    <section className="panel" aria-label={title}>
      <h2>{title}</h2>
      {items.length === 0 ? (
        <p className="note">{empty ?? "Nothing here."}</p>
      ) : (
        <ul className="status-list">
          {items.map((item, i) => (
            <li key={i}>
              <span className={`pill ${item.state}`}>{STATE_WORDS[item.state]}</span>
              <span className="status-title">{item.title}</span>
              <span className="status-detail">{item.detail}</span>
              {item.progress !== undefined && <progress max={100} value={item.progress} aria-label={`${item.title} progress`} />}
            </li>
          ))}
        </ul>
      )}
      {note && <p className="note">{note}</p>}
    </section>
  );
}
