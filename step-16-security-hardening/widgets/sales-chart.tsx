import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { callTool, isNumber, isObject, isString, money, Status, useToolView } from "./shared";

type GroupBy = "month" | "product" | "customer";
const GROUPS: { id: GroupBy; label: string }[] = [
  { id: "month", label: "By month" },
  { id: "product", label: "By product" },
  { id: "customer", label: "By customer" },
];

interface Bar {
  label: string;
  revenue: number;
}
interface Summary {
  group_by: GroupBy;
  bars: Bar[];
  truncated: boolean;
  total: { orders: number; revenue: number };
  from_date?: string;
  to_date?: string;
}

const isGroupBy = (value: unknown): value is GroupBy => value === "month" || value === "product" || value === "customer";

function parseSummary(value: unknown): Summary | null {
  if (!isObject(value) || !isGroupBy(value.group_by) || !Array.isArray(value.columns) || !Array.isArray(value.rows) || !isObject(value.total)) return null;
  const labelKey = value.columns[0];
  if (!isString(labelKey) || !isNumber(value.total.orders) || !isNumber(value.total.revenue)) return null;
  const bars: Bar[] = [];
  for (const row of value.rows) {
    if (!isObject(row) || !isNumber(row.revenue)) return null;
    bars.push({ label: String(row[labelKey] ?? ""), revenue: row.revenue });
  }
  const f = isObject(value.filters) ? value.filters : {};
  return {
    group_by: value.group_by,
    bars,
    truncated: value.truncated === true,
    total: { orders: value.total.orders, revenue: value.total.revenue },
    ...(isString(f.from_date) ? { from_date: f.from_date } : {}),
    ...(isString(f.to_date) ? { to_date: f.to_date } : {}),
  };
}

// "2026-03" -> "Mar 26": short enough to sit under a column.
function shortMonth(label: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(label);
  if (!match) return label;
  const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${names[Number(match[2]) - 1] ?? match[2]} ${match[1].slice(2)}`;
}

function SalesChart() {
  const { app, view } = useToolView("sales-chart", parseSummary);
  const [shown, setShown] = useState<{ source: Summary; summary: Summary } | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  if (view.status !== "ready") return <Status view={view} what="the sales chart" />;
  // A fresh result from the model replaces whatever the buttons last fetched.
  const incoming = view.data;
  const summary = shown && shown.source === incoming ? shown.summary : incoming;

  async function regroup(group: GroupBy) {
    if (!app || group === summary.group_by || busy) return;
    setBusy(true);
    setProblem(null);
    const outcome = await callTool(app, "get_sales_summary", { group_by: group, ...(summary.from_date ? { from_date: summary.from_date } : {}), ...(summary.to_date ? { to_date: summary.to_date } : {}) }, parseSummary);
    setBusy(false);
    if (!outcome.ok) return setProblem(outcome.message);
    setShown({ source: incoming, summary: outcome.data });
  }

  const max = Math.max(1, ...summary.bars.map((b) => b.revenue));
  const vertical = summary.group_by === "month";
  const label = (b: Bar) => (vertical ? shortMonth(b.label) : b.label);
  const period = summary.from_date || summary.to_date ? `${summary.from_date ?? "the start"} to ${summary.to_date ?? "today"}` : "all time";

  return (
    <section aria-label="Sales chart">
      <header className="bar">
        <h1>Sales {GROUPS.find((g) => g.id === summary.group_by)?.label.toLowerCase()}</h1>
        <span className="note">{period}</span>
      </header>
      <div className="tabs" role="group" aria-label="Group the sales by">
        {GROUPS.map((g) => (
          <button key={g.id} type="button" aria-pressed={g.id === summary.group_by} disabled={busy} onClick={() => regroup(g.id)}>
            {g.label}
          </button>
        ))}
      </div>
      {problem && <p className="error" role="alert">{problem}</p>}
      {summary.bars.length === 0 ? (
        <p className="note">No sales to chart for this period.</p>
      ) : vertical ? (
        <ol className="columns" aria-label="Revenue per month">
          {summary.bars.map((b) => (
            <li key={b.label} title={`${label(b)}: ${money(b.revenue)}`}>
              <span className="value">{money(Math.round(b.revenue))}</span>
              <span className="column" style={{ height: `${Math.max(2, (b.revenue / max) * 100)}%` }} />
              <span className="tick">{label(b)}</span>
            </li>
          ))}
        </ol>
      ) : (
        <ol className="rows" aria-label={`Revenue per ${summary.group_by}`}>
          {summary.bars.map((b) => (
            <li key={b.label}>
              <span className="name" title={b.label}>{b.label}</span>
              <span className="track"><span className="fill" style={{ width: `${Math.max(1, (b.revenue / max) * 100)}%` }} /></span>
              <span className="value">{money(b.revenue)}</span>
            </li>
          ))}
        </ol>
      )}
      <footer className="bar">
        <span>
          <strong>{money(summary.total.revenue)}</strong> from {summary.total.orders} orders
        </span>
        {summary.truncated && <span className="note">Showing {summary.group_by === "month" ? "the latest" : "the top"} {summary.bars.length}.</span>}
      </footer>
    </section>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesChart />
  </StrictMode>,
);
