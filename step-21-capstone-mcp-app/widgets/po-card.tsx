import { createRoot } from "react-dom/client";
import { isNumber, isObject, isString, money, Status, useToolView } from "./shared";
type PO = { id: string; supplier_name: string; status: string; note: string; created_at: string; item_count: number; total_cents: number };
function parse(value: unknown): { purchase_orders: PO[] } | null {
  if (!isObject(value) || !Array.isArray(value.purchase_orders)) return null;
  const purchase_orders = value.purchase_orders.filter((p): p is PO => isObject(p) && isString(p.id) && isString(p.supplier_name) && isString(p.status) && isString(p.note) && isString(p.created_at) && isNumber(p.item_count) && isNumber(p.total_cents));
  return { purchase_orders };
}
function App() {
  const { view } = useToolView("po-card", parse);
  if (view.status !== "ready") return <div className="card"><h1>Purchase orders</h1><Status view={view} what="purchase orders" /></div>;
  const pos = view.data.purchase_orders;
  return <div className="card"><h1>Purchase orders</h1><p className="muted">Draft POs need manager approval before sending.</p>
    {pos.map(po => <div key={po.id} className="panel" style={{marginBottom:8}}>
      <div><strong>{po.id.slice(0,8)}</strong> — {po.supplier_name} <span className="muted">({po.status})</span></div>
      <div className="muted">{po.item_count} items · {money(po.total_cents/100)} · {po.created_at}</div>
      {po.note && <div>Note: {po.note}</div>}
    </div>)}
    {!pos.length && <p className="note">No purchase orders.</p>}
  </div>;
}
createRoot(document.getElementById("root")!).render(<App />);
