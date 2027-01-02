import { createRoot } from "react-dom/client";
import { isNumber, isObject, money, Status, useToolView } from "./shared";
type K = { product_count: number; low_stock_count: number; open_purchase_orders: number; stock_value_cents: number; recent_receipts: number };
function parse(value: unknown): K | null {
  if (!isObject(value)) return null;
  const { product_count, low_stock_count, open_purchase_orders, stock_value_cents, recent_receipts } = value;
  if (![product_count, low_stock_count, open_purchase_orders, stock_value_cents, recent_receipts].every(isNumber)) return null;
  return { product_count, low_stock_count, open_purchase_orders, stock_value_cents, recent_receipts } as K;
}
function Card({label,value}:{label:string;value:string|number}) {
  return <div className="panel" style={{minWidth:140}}><div className="muted" style={{fontSize:12}}>{label}</div><div style={{fontSize:28,fontWeight:700}}>{value}</div></div>;
}
function App() {
  const { view } = useToolView("kpi-dashboard", parse);
  if (view.status !== "ready") return <div className="card"><h1>Inventory dashboard</h1><Status view={view} what="KPIs" /></div>;
  const d = view.data;
  return <div className="card"><h1>Inventory dashboard</h1>
    <div style={{display:'flex',gap:12,flexWrap:'wrap'}}>
      <Card label="Products" value={d.product_count} />
      <Card label="Low stock" value={d.low_stock_count} />
      <Card label="Open POs" value={d.open_purchase_orders} />
      <Card label="Stock value" value={money(d.stock_value_cents/100)} />
      <Card label="Receipts (30d)" value={d.recent_receipts} />
    </div>
  </div>;
}
createRoot(document.getElementById("root")!).render(<App />);
