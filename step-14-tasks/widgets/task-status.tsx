import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { callTool, isNumber, isObject, isString, money, Status, useToolView } from "./shared";

// Shows one report run: a progress bar while it builds, a notice while it waits for the user,
// then the finished report. It refreshes itself by asking get_report_status through the host
// every few seconds, and stops once the run has nothing more to do on its own.
interface Line {
  name: string;
  revenue: number;
}
interface Run {
  run_id: string;
  status: string;
  current_step: string;
  period: { from: string; to: string };
  progress: { done: number; total: number };
  reason?: string;
  summary?: { orders: number; revenue: number; best_month?: string; products: Line[]; customers: Line[] };
}

function lines(value: unknown, key: string): Line[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => (isObject(item) && isString(item[key]) && isNumber(item.revenue) ? [{ name: item[key] as string, revenue: item.revenue }] : []));
}

function parseRun(value: unknown): Run | null {
  if (!isObject(value) || !isObject(value.run)) return null;
  const r = value.run;
  if (!isString(r.run_id) || !isString(r.status) || !isString(r.current_step) || !isObject(r.period) || !isString(r.period.from) || !isString(r.period.to)) return null;
  const p = isObject(r.progress) && isNumber(r.progress.done) && isNumber(r.progress.total) ? { done: r.progress.done, total: r.progress.total } : { done: 0, total: 0 };
  const s = isObject(r.summary) ? r.summary : undefined;
  const total = s && isObject(s.total) && isNumber(s.total.orders) && isNumber(s.total.revenue) ? s.total : undefined;
  return {
    run_id: r.run_id,
    status: r.status,
    current_step: r.current_step,
    period: { from: r.period.from, to: r.period.to },
    progress: p,
    ...(isString(r.reason) ? { reason: r.reason } : {}),
    ...(s && total ? { summary: { orders: total.orders as number, revenue: total.revenue as number, ...(isString(s.best_month) ? { best_month: s.best_month } : {}), products: lines(s.top_products, "product"), customers: lines(s.top_customers, "customer") } } : {}),
  };
}

// Statuses a person has to act on, or that are over: nothing changes by itself, so stop asking.
const SETTLED = new Set(["awaiting_confirmation", "awaiting_approval", "published", "refused", "expired", "failed", "cancelled"]);
const LABEL: Record<string, string> = {
  running: "Building the report",
  awaiting_confirmation: "Waiting for your confirmation",
  awaiting_approval: "Ready: waiting for an admin to publish it",
  published: "Published",
  refused: "Refused",
  expired: "Expired",
  failed: "Failed",
  cancelled: "Cancelled",
};

function TaskStatus() {
  const { app, view } = useToolView("task-status", parseRun);
  const [fresh, setFresh] = useState<{ source: Run; run: Run } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const incoming = view.status === "ready" ? view.data : null;
  const run = incoming && fresh && fresh.source === incoming ? fresh.run : incoming;

  useEffect(() => {
    if (!app || !incoming || !run || SETTLED.has(run.status)) return;
    const timer = setTimeout(async () => {
      const outcome = await callTool(app, "get_report_status", { run_id: run.run_id }, parseRun);
      if (!outcome.ok) return setProblem(outcome.message);
      setProblem(null);
      setFresh({ source: incoming, run: outcome.data });
    }, 3000);
    return () => clearTimeout(timer);
  }, [app, incoming, run]);

  if (!run) return <Status view={view} what="the report task" />;
  const percent = run.progress.total > 0 ? Math.round((run.progress.done / run.progress.total) * 100) : run.status === "running" ? 0 : 100;
  const done = run.status === "awaiting_approval" || run.status === "published";

  return (
    <section aria-label="Report task">
      <header className="bar">
        <h1>Sales report</h1>
        <span className="note">{run.period.from} to {run.period.to}</span>
      </header>
      <p role="status"><strong>{LABEL[run.status] ?? run.status}</strong> <span className="note">({run.current_step})</span></p>
      <div role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={done ? 100 : percent} aria-label="Report progress" className="track">
        <span className="fill" style={{ width: `${done ? 100 : percent}%` }} />
      </div>
      {run.progress.total > 0 && <p className="note">{run.progress.done} of {run.progress.total} months read</p>}
      {run.status === "awaiting_confirmation" && <p className="note">This report covers more than a year. Tell Claude whether to go on.</p>}
      {run.reason && <p className="error" role="alert">{run.reason}</p>}
      {problem && <p className="error" role="alert">{problem}</p>}
      {run.summary && (
        <>
          <p>
            <strong>{money(run.summary.revenue)}</strong> from {run.summary.orders} orders{run.summary.best_month ? `, best month ${run.summary.best_month}` : ""}
          </p>
          <ol className="rows" aria-label="Top products">
            {run.summary.products.map((p) => (
              <li key={p.name}><span className="name" title={p.name}>{p.name}</span><span className="value">{money(p.revenue)}</span></li>
            ))}
          </ol>
          <ol className="rows" aria-label="Top customers">
            {run.summary.customers.map((c) => (
              <li key={c.name}><span className="name" title={c.name}>{c.name}</span><span className="value">{money(c.revenue)}</span></li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TaskStatus />
  </StrictMode>,
);
