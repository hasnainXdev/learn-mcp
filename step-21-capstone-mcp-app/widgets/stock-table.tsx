import { createRoot } from "react-dom/client";
import { isNumber, isObject, isString, Status, useToolView } from "./shared";

type Product = { id: string; sku: string; name: string; category: string; supplier: string; unit_cost_cents: number; reorder_point: number; stock_on_hand: number; unit: string };
function parse(value: unknown): { products: Product[] } | null {
  if (!isObject(value) || !Array.isArray(value.products)) return null;
  const products = value.products.filter((p): p is Product => isObject(p) && isString(p.id) && isString(p.sku) && isString(p.name) && isString(p.category) && isString(p.supplier) && isNumber(p.unit_cost_cents) && isNumber(p.reorder_point) && isNumber(p.stock_on_hand) && isString(p.unit));
  return { products };
}
function App() {
  const { view } = useToolView("stock-table", parse);
  if (view.status !== "ready") return <div className="card"><h1>Stock levels</h1><Status view={view} what="stock levels" /></div>;
  const { products } = view.data;
  return <div className="card"><h1>Stock levels</h1><p className="muted">Low-stock items are highlighted.</p>
    <table><thead><tr><th>SKU</th><th>Product</th><th>Supplier</th><th>On hand</th><th>Reorder point</th></tr></thead>
      <tbody>{products.map(p => <tr key={p.id} style={p.stock_on_hand <= p.reorder_point ? {background:"var(--warning-bg, #fff3cd)"} : undefined}>
        <td>{p.sku}</td><td>{p.name}</td><td>{p.supplier}</td><td>{p.stock_on_hand} {p.unit}</td><td>{p.reorder_point}</td>
      </tr>)}</tbody></table>
    {!products.length && <p className="note">No products.</p>}
  </div>;
}
createRoot(document.getElementById("root")!).render(<App />);
