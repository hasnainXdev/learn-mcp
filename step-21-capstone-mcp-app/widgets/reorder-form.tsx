import { createRoot } from "react-dom/client";
import { isNumber, isObject, isString, money, Status, useToolView } from "./shared";
type P = { id: string; name: string; sku: string; supplier_name: string; stock_on_hand: number; reorder_point: number; suggested_quantity: number; unit_cost_cents: number };
function parse(value: unknown): { products: P[] } | null {
  if (!isObject(value) || !Array.isArray(value.products)) return null;
  const products = value.products.filter((p): p is P => isObject(p) && isString(p.id) && isString(p.name) && isString(p.sku) && isString(p.supplier_name) && isNumber(p.stock_on_hand) && isNumber(p.reorder_point) && isNumber(p.suggested_quantity) && isNumber(p.unit_cost_cents));
  return { products };
}
function App() {
  const { view } = useToolView("reorder-form", parse);
  if (view.status !== "ready") return <div className="card"><h1>Reorder form</h1><Status view={view} what="reorder suggestions" /></div>;
  const { products } = view.data;
  return <div className="card"><h1>Reorder form</h1><p className="muted">Suggested quantities are based on reorder point and current stock. Ask the assistant to create a PO when ready.</p>
    <table><thead><tr><th>Product</th><th>Supplier</th><th>On hand</th><th>Reorder point</th><th>Suggested qty</th><th>Est. cost</th></tr></thead>
      <tbody>{products.map(p => <tr key={p.id}><td>{p.name} <span className="muted">({p.sku})</span></td><td>{p.supplier_name}</td><td>{p.stock_on_hand}</td><td>{p.reorder_point}</td><td>{p.suggested_quantity}</td><td>{money((p.suggested_quantity*p.unit_cost_cents)/100)}</td></tr>)}</tbody></table>
    {!products.length && <p className="note">No low-stock products.</p>}
  </div>;
}
createRoot(document.getElementById("root")!).render(<App />);
