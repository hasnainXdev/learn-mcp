import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BarChart, DataTable, KpiCard, StatusList, type Bar, type Format, type KpiItem, type StatusItem } from "./parts";
import { isNumber, isObject, isString, Status, useToolView } from "./shared";

// The dashboard: one screen that lays out the panels the model chose, in order, from the four parts in
// parts.tsx. It holds no data of its own and calls nothing back: it draws what the tool result hands it.
// A panel it does not recognise is skipped (and said so), never drawn as raw HTML.

type Panel =
  | { kind: "kpi"; title: string; items: KpiItem[]; note?: string }
  | { kind: "chart"; title: string; orientation: "columns" | "rows"; format: "money" | "number"; series: Bar[]; note?: string }
  | { kind: "table"; title: string; columns: string[]; formats: Format[]; rows: (string | number)[][]; note?: string }
  | { kind: "status"; title: string; items: StatusItem[]; empty?: string; note?: string };

interface Dashboard {
  title: string;
  period: string;
  panels: Panel[];
  skipped: number;
}

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(isString);
const optString = (v: unknown) => (isString(v) ? v : undefined);

function parsePanel(p: unknown): Panel | null {
  if (!isObject(p) || !isString(p.title)) return null;
  const note = optString(p.note);
  if (p.kind === "kpi" && Array.isArray(p.items)) {
    const items: KpiItem[] = [];
    for (const i of p.items) {
      if (!isObject(i) || !isString(i.label) || !isNumber(i.value) || (i.format !== "money" && i.format !== "number")) return null;
      items.push({ label: i.label, value: i.value, format: i.format, ...(isNumber(i.previous) ? { previous: i.previous } : {}), ...(isNumber(i.change_pct) ? { change_pct: i.change_pct } : {}) });
    }
    return { kind: "kpi", title: p.title, items, note };
  }
  if (p.kind === "chart" && Array.isArray(p.series) && (p.orientation === "columns" || p.orientation === "rows") && (p.format === "money" || p.format === "number")) {
    const series: Bar[] = [];
    for (const s of p.series) {
      if (!isObject(s) || !isString(s.label) || !isNumber(s.value)) return null;
      series.push({ label: s.label, value: s.value, ...(s.estimate === true ? { estimate: true } : {}) });
    }
    return { kind: "chart", title: p.title, orientation: p.orientation, format: p.format, series, note };
  }
  if (p.kind === "table" && strings(p.columns) && Array.isArray(p.formats) && Array.isArray(p.rows)) {
    const formats = p.formats.map((f): Format => (f === "money" || f === "number" ? f : "text"));
    const rows: (string | number)[][] = [];
    for (const r of p.rows) {
      if (!Array.isArray(r) || !r.every((c) => isString(c) || isNumber(c))) return null;
      rows.push(r as (string | number)[]);
    }
    return { kind: "table", title: p.title, columns: p.columns, formats, rows, note };
  }
  if (p.kind === "status" && Array.isArray(p.items)) {
    const items: StatusItem[] = [];
    for (const i of p.items) {
      if (!isObject(i) || !isString(i.title) || !isString(i.detail)) return null;
      const state = i.state === "done" || i.state === "working" || i.state === "waiting" || i.state === "failed" ? i.state : "info";
      items.push({ title: i.title, detail: i.detail, state, ...(isNumber(i.progress) ? { progress: i.progress } : {}) });
    }
    return { kind: "status", title: p.title, items, empty: optString(p.empty), note };
  }
  return null;
}

function parseDashboard(value: unknown): Dashboard | null {
  if (!isObject(value) || !isString(value.title) || !isObject(value.period) || !isString(value.period.label) || !Array.isArray(value.panels)) return null;
  const panels: Panel[] = [];
  let skipped = 0;
  for (const raw of value.panels) {
    const panel = parsePanel(raw);
    if (panel) panels.push(panel);
    else skipped++;
  }
  return { title: value.title, period: value.period.label, panels, skipped };
}

function DashboardScreen() {
  const { view } = useToolView("dashboard", parseDashboard);
  if (view.status !== "ready") return <Status view={view} what="the dashboard" />;
  const d = view.data;
  return (
    <main aria-label={d.title}>
      <header className="bar">
        <h1>{d.title}</h1>
        <span className="note">{d.period}</span>
      </header>
      <div className="grid">
        {d.panels.map((panel, i) => {
          switch (panel.kind) {
            case "kpi":
              return <KpiCard key={i} {...panel} />;
            case "chart":
              return <BarChart key={i} {...panel} />;
            case "table":
              return <DataTable key={i} {...panel} />;
            case "status":
              return <StatusList key={i} {...panel} />;
          }
        })}
      </div>
      {d.skipped > 0 && <p className="error" role="alert">{d.skipped} panel(s) could not be shown.</p>}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <DashboardScreen />
  </StrictMode>,
);
