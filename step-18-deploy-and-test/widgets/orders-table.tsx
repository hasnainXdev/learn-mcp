import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { callTool, isNumber, isObject, isString, money, Status, useToolView } from "./shared";

interface Order {
  order_id: number;
  order_date: string;
  customer: string;
  city: string;
  lines: number;
  units: number;
  total: number;
}
interface Filters {
  from_date?: string;
  to_date?: string;
  customer?: string;
  product?: string;
  limit: number;
}
interface Page {
  orders: Order[];
  has_more: boolean;
  next_cursor: string | null;
  filters: Filters;
}

// Check the shape before drawing: the result comes from outside this page.
function parsePage(value: unknown): Page | null {
  if (!isObject(value) || !Array.isArray(value.orders) || !isObject(value.filters)) return null;
  const orders: Order[] = [];
  for (const o of value.orders) {
    if (!isObject(o) || !isNumber(o.order_id) || !isString(o.order_date) || !isString(o.customer) || !isString(o.city) || !isNumber(o.lines) || !isNumber(o.units) || !isNumber(o.total)) return null;
    orders.push({ order_id: o.order_id, order_date: o.order_date, customer: o.customer, city: o.city, lines: o.lines, units: o.units, total: o.total });
  }
  const f = value.filters;
  const filters: Filters = {
    limit: isNumber(f.limit) ? f.limit : 20,
    ...(isString(f.from_date) ? { from_date: f.from_date } : {}),
    ...(isString(f.to_date) ? { to_date: f.to_date } : {}),
    ...(isString(f.customer) ? { customer: f.customer } : {}),
    ...(isString(f.product) ? { product: f.product } : {}),
  };
  return { orders, has_more: value.has_more === true, next_cursor: isString(value.next_cursor) ? value.next_cursor : null, filters };
}

function describeFilters(f: Filters): string {
  const parts: string[] = [];
  if (f.from_date || f.to_date) parts.push(`${f.from_date ?? "the start"} to ${f.to_date ?? "today"}`);
  if (f.customer) parts.push(`customer “${f.customer}”`);
  if (f.product) parts.push(`product “${f.product}”`);
  return parts.length > 0 ? parts.join(" · ") : "All orders";
}

function OrdersTable() {
  const { app, view } = useToolView("orders-table", parsePage);
  // Pages already fetched, so "Previous" costs no call. A new result from the model starts over.
  const [fetched, setFetched] = useState<{ source: Page; pages: Page[]; index: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  if (view.status !== "ready") return <Status view={view} what="orders" />;
  const state = fetched && fetched.source === view.data ? fetched : { source: view.data, pages: [view.data], index: 0 };
  const page = state.pages[state.index];

  async function next() {
    if (!app) return;
    if (state.index < state.pages.length - 1) return setFetched({ ...state, index: state.index + 1 });
    if (!page.has_more || !page.next_cursor) return;
    setBusy(true);
    setProblem(null);
    const outcome = await callTool(app, "list_orders", { ...page.filters, cursor: page.next_cursor }, parsePage);
    setBusy(false);
    if (!outcome.ok) return setProblem(outcome.message);
    setFetched({ source: state.source, pages: [...state.pages, outcome.data], index: state.index + 1 });
  }

  function ask(order: Order) {
    app?.sendMessage({ role: "user", content: [{ type: "text", text: `Tell me more about order ${order.order_id} for ${order.customer}.` }] }).catch(() => undefined);
  }

  const hasNext = state.index < state.pages.length - 1 || (page.has_more && page.next_cursor !== null);
  const pageTotal = page.orders.reduce((sum, o) => sum + o.total, 0);

  return (
    <section aria-label="Orders">
      <header className="bar">
        <h1>Orders</h1>
        <span className="note">{describeFilters(page.filters)}</span>
      </header>
      {page.orders.length === 0 ? (
        <p className="note">No orders to show. Try a wider period or a different customer or product.</p>
      ) : (
        <div className="scroll">
          <table>
            <caption className="sr-only">Orders, newest first. Page {state.index + 1}.</caption>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col">City</th>
                <th scope="col" className="num">Lines</th>
                <th scope="col" className="num">Units</th>
                <th scope="col" className="num">Total</th>
                <th scope="col"><span className="sr-only">Ask about this order</span></th>
              </tr>
            </thead>
            <tbody>
              {page.orders.map((o) => (
                <tr key={o.order_id}>
                  <th scope="row">#{o.order_id}</th>
                  <td>{o.order_date}</td>
                  <td>{o.customer}</td>
                  <td>{o.city}</td>
                  <td className="num">{o.lines}</td>
                  <td className="num">{o.units}</td>
                  <td className="num">{money(o.total)}</td>
                  <td>
                    <button type="button" className="link" onClick={() => ask(o)} aria-label={`Ask about order ${o.order_id}`}>Ask</button>
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row" colSpan={6}>This page ({page.orders.length} orders)</th>
                <td className="num">{money(pageTotal)}</td>
                <td />
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      {problem && <p className="error" role="alert">{problem}</p>}
      <footer className="bar">
        <button type="button" disabled={state.index === 0 || busy} onClick={() => setFetched({ ...state, index: state.index - 1 })}>← Newer</button>
        <span className="note" aria-live="polite">{busy ? "Loading…" : `Page ${state.index + 1}`}</span>
        <button type="button" disabled={!hasNext || busy} onClick={next}>Older →</button>
      </footer>
    </section>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrdersTable />
  </StrictMode>,
);
