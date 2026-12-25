import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { callTool, isNumber, isObject, isString, money, Status, tellModel, useToolView } from "./shared";

interface Customer {
  customer_id: number;
  name: string;
  city: string;
}
interface Product {
  product_id: number;
  name: string;
  list_price: number;
}
interface Options {
  customers: Customer[];
  products: Product[];
  truncated: boolean;
  prefill: { customer_name?: string; items: { product_name: string; quantity: number }[] };
}
interface Line {
  key: number;
  product_id: number | "";
  quantity: number;
}
interface Created {
  order_id: number;
  customer: string;
  total: number;
  units: number;
}

function parseOptions(value: unknown): Options | null {
  if (!isObject(value) || !Array.isArray(value.customers) || !Array.isArray(value.products)) return null;
  const customers: Customer[] = [];
  for (const c of value.customers) {
    if (!isObject(c) || !isNumber(c.customer_id) || !isString(c.name) || !isString(c.city)) return null;
    customers.push({ customer_id: c.customer_id, name: c.name, city: c.city });
  }
  const products: Product[] = [];
  for (const p of value.products) {
    if (!isObject(p) || !isNumber(p.product_id) || !isString(p.name) || !isNumber(p.list_price)) return null;
    products.push({ product_id: p.product_id, name: p.name, list_price: p.list_price });
  }
  const pre = isObject(value.prefill) ? value.prefill : {};
  const items = Array.isArray(pre.items) ? pre.items.flatMap((i) => (isObject(i) && isString(i.product_name) && isNumber(i.quantity) ? [{ product_name: i.product_name, quantity: i.quantity }] : [])) : [];
  return { customers, products, truncated: value.truncated === true, prefill: { ...(isString(pre.customer_name) ? { customer_name: pre.customer_name } : {}), items } };
}

// The create_order result: only what the confirmation needs.
function parseCreated(value: unknown): Created | null {
  if (!isObject(value) || !isObject(value.order)) return null;
  const o = value.order;
  return isNumber(o.order_id) && isString(o.customer) && isNumber(o.total) && isNumber(o.units) ? { order_id: o.order_id, customer: o.customer, total: o.total, units: o.units } : null;
}

const MAX_LINES = 20;
const today = () => new Date().toISOString().slice(0, 10);
let nextKey = 1;

function startingLines(options: Options): Line[] {
  const lines = options.prefill.items.flatMap((item) => {
    const product = options.products.find((p) => p.name.toLowerCase() === item.product_name.toLowerCase());
    return product ? [{ key: nextKey++, product_id: product.product_id, quantity: item.quantity }] : [];
  });
  return lines.length > 0 ? lines : [{ key: nextKey++, product_id: "" as const, quantity: 1 }];
}

function OrderForm() {
  const { app, view } = useToolView("order-form", parseOptions);
  const [customerId, setCustomerId] = useState<number | "" | null>(null); // null = not touched yet: use the prefill
  const [lines, setLines] = useState<Line[] | null>(null);
  const [date, setDate] = useState(today());
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [created, setCreated] = useState<Created | null>(null);

  if (view.status !== "ready") return <Status view={view} what="the order form" />;
  const options = view.data;

  const chosenCustomer = customerId ?? options.customers.find((c) => c.name.toLowerCase() === options.prefill.customer_name?.toLowerCase())?.customer_id ?? "";
  const currentLines = lines ?? startingLines(options);
  const priceOf = (id: number | "") => options.products.find((p) => p.product_id === id)?.list_price ?? 0;
  const total = currentLines.reduce((sum, l) => sum + Math.round(priceOf(l.product_id) * 100) * l.quantity, 0) / 100;
  const ready = chosenCustomer !== "" && date !== "" && date <= today() && currentLines.every((l) => l.product_id !== "" && Number.isInteger(l.quantity) && l.quantity >= 1 && l.quantity <= 1000);
  const duplicate = new Set(currentLines.map((l) => l.product_id).filter((id) => id !== "")).size !== currentLines.filter((l) => l.product_id !== "").length;

  const changeLine = (key: number, patch: Partial<Line>) => setLines(currentLines.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  // A button handler, not a <form> submit: a host may sandbox the page without
  // "allow-forms", and a blocked form submit would silently do nothing.
  async function submit() {
    // One click saves ONE order. The button stays off until the server answers,
    // because create_order makes a new order every time it is called.
    if (!app || busy || !ready || duplicate || typeof chosenCustomer !== "number") return;
    setBusy(true);
    setProblem(null);
    const outcome = await callTool(
      app,
      "create_order",
      { customer_id: chosenCustomer, order_date: date, items: currentLines.map((l) => ({ product_id: l.product_id, quantity: l.quantity })) },
      parseCreated,
    );
    setBusy(false);
    if (!outcome.ok) return setProblem(outcome.message);
    setCreated(outcome.data);
    tellModel(app, `The user saved order ${outcome.data.order_id} for ${outcome.data.customer} from the order form: ${outcome.data.units} units, total ${money(outcome.data.total)}.`);
  }

  function reset() {
    setCreated(null);
    setLines(null);
    setCustomerId(null);
    setProblem(null);
  }

  if (created) {
    return (
      <section aria-label="Order saved" className="done">
        <h1>Order #{created.order_id} saved</h1>
        <p>
          {created.customer} · {created.units} units · <strong>{money(created.total)}</strong>
        </p>
        <button type="button" onClick={reset}>Create another order</button>
      </section>
    );
  }

  return (
    <div role="form" aria-label="New order">
      <header className="bar">
        <h1>New order</h1>
        <span className="note">Prices are today’s list prices</span>
      </header>
      <div className="field">
        <label htmlFor="customer">Customer</label>
        <select id="customer" value={chosenCustomer} onChange={(e) => setCustomerId(e.target.value === "" ? "" : Number(e.target.value))}>
          <option value="">Choose a customer…</option>
          {options.customers.map((c) => (
            <option key={c.customer_id} value={c.customer_id}>{c.name} ({c.city})</option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor="date">Order date</label>
        <input id="date" type="date" value={date} max={today()} min="2000-01-01" onChange={(e) => setDate(e.target.value)} />
      </div>
      <fieldset>
        <legend>Products</legend>
        {currentLines.map((l, index) => (
          <div className="line" key={l.key}>
            <select aria-label={`Product, line ${index + 1}`} value={l.product_id} onChange={(e) => changeLine(l.key, { product_id: e.target.value === "" ? "" : Number(e.target.value) })}>
              <option value="">Choose a product…</option>
              {options.products.map((p) => (
                <option key={p.product_id} value={p.product_id}>{p.name} · {money(p.list_price)}</option>
              ))}
            </select>
            <input aria-label={`Quantity, line ${index + 1}`} type="number" min={1} max={1000} step={1} value={l.quantity} onChange={(e) => changeLine(l.key, { quantity: Number(e.target.value) })} />
            <span className="num">{money(priceOf(l.product_id) * l.quantity)}</span>
            <button type="button" className="link" disabled={currentLines.length === 1} onClick={() => setLines(currentLines.filter((x) => x.key !== l.key))} aria-label={`Remove line ${index + 1}`}>Remove</button>
          </div>
        ))}
        <button type="button" disabled={currentLines.length >= MAX_LINES} onClick={() => setLines([...currentLines, { key: nextKey++, product_id: "", quantity: 1 }])}>+ Add a product</button>
      </fieldset>
      {duplicate && <p className="error" role="alert">A product is on two lines. Put them on one line with the total quantity.</p>}
      {options.truncated && <p className="note">The company has more customers or products than this form lists. Ask in the chat for one that is missing.</p>}
      {problem && <p className="error" role="alert">{problem}</p>}
      <footer className="bar">
        <span>Total <strong>{money(total)}</strong></span>
        <button type="button" className="primary" onClick={submit} disabled={!ready || duplicate || busy}>{busy ? "Saving…" : "Create order"}</button>
      </footer>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrderForm />
  </StrictMode>,
);
