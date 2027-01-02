export type SeededOrg = { orgId: string; slug: string; name: string };
export type SeededProduct = { id: string; sku: string; name: string; unitCostCents: number; reorderPoint: number; stockOnHand: number };
export type SeededSupplier = { id: string; name: string; leadTimeDays: number };

export const DEMO_ORG_A = "org_stockroom_demo_a";
export const DEMO_ORG_B = "org_stockroom_demo_b";

export function supplierId(orgId: string, n: number) { return `${orgId}-supplier-${n}`; }
export function categoryId(orgId: string, n: number) { return `${orgId}-category-${n}`; }
export function productId(orgId: string, n: number) { return `${orgId}-product-${n}`; }
export function movementId(orgId: string, n: number) { return `${orgId}-movement-${n}`; }
export function poId(orgId: string, n: number) { return `${orgId}-po-${n}`; }

export function seedSql(org: SeededOrg, offset: number): string {
  const o = org.orgId;
  const p = (n: number) => productId(o, n);
  const s = (n: number) => supplierId(o, n);
  const c = (n: number) => categoryId(o, n);
  const m = (n: number) => movementId(o, n);
  const po = (n: number) => poId(o, n);
  const base = (v: number) => v + offset;
  const q = (v: string) => `'${v.replace(/'/g, "''")}'`;
  return `
INSERT INTO suppliers (org_id, id, name, email, lead_time_days, payment_terms, notes) VALUES
 (${q(o)}, ${q(s(1))}, ${q(org.slug==='acme-parts'?'Northline Parts':'Harbor Supply')}, ${q('orders@supplier.example')}, 5, 'Net 30', 'Preferred for fasteners')
ON CONFLICT (org_id, id) DO NOTHING;
INSERT INTO suppliers (org_id, id, name, email, lead_time_days, payment_terms, notes) VALUES
 (${q(o)}, ${q(s(2))}, ${q(org.slug==='acme-parts'?'Metro Electrical':'Crescent Industrial')}, ${q('sales@supplier2.example')}, 9, 'Net 15', 'Bulk packaging')
ON CONFLICT (org_id, id) DO NOTHING;
INSERT INTO categories (org_id, id, name) VALUES (${q(o)}, ${q(c(1))}, 'Fasteners'), (${q(o)}, ${q(c(2))}, 'Electrical') ON CONFLICT (org_id, id) DO NOTHING;
INSERT INTO products (org_id, id, sku, name, category_id, supplier_id, unit_cost_cents, reorder_point, stock_on_hand, unit) VALUES
 (${q(o)}, ${q(p(1))}, 'SKU-${offset}01', ${q(org.slug==='acme-parts'?'M8 Bolt':'Box Tape')}, ${q(c(1))}, ${q(s(1))}, ${base(120)}, 20, ${base(8)}, 'ea'),
 (${q(o)}, ${q(p(2))}, 'SKU-${offset}02', ${q(org.slug==='acme-parts'?'Cable Tie':'Safety Gloves')}, ${q(c(2))}, ${q(s(2))}, ${base(90)}, 30, ${base(45)}, 'pack'),
 (${q(o)}, ${q(p(3))}, 'SKU-${offset}03', ${q(org.slug==='acme-parts'?'Washer Set':'LED Lamp')}, ${q(c(1))}, ${q(s(1))}, ${base(60)}, 15, ${base(12)}, 'box')
ON CONFLICT (org_id, id) DO NOTHING;
INSERT INTO stock_movements (org_id, id, product_id, kind, quantity, note, actor_user_id, occurred_at) VALUES
 (${q(o)}, ${q(m(1))}, ${q(p(1))}, 'receipt', 30, 'Initial stock', 'seed', now() - interval '10 days'),
 (${q(o)}, ${q(m(2))}, ${q(p(1))}, 'issue', 22, 'Picked for orders', 'seed', now() - interval '2 days'),
 (${q(o)}, ${q(m(3))}, ${q(p(3))}, 'receipt', 12, 'Supplier delivery', 'seed', now() - interval '5 days')
ON CONFLICT (org_id, id) DO NOTHING;
INSERT INTO purchase_orders (org_id, id, supplier_id, status, note, created_by, approved_by, created_at) VALUES
 (${q(o)}, ${q(po(1))}, ${q(s(1))}, 'draft', 'Weekly replenishment', 'seed', NULL, now() - interval '1 day')
ON CONFLICT (org_id, id) DO NOTHING;
INSERT INTO purchase_order_items (org_id, id, purchase_order_id, product_id, quantity, unit_cost_cents) VALUES
 (${q(o)}, ${q(po(1)+'-item-1')}, ${q(po(1))}, ${q(p(1))}, 40, ${base(120)})
ON CONFLICT (org_id, id) DO NOTHING;
INSERT INTO supplier_terms (org_id, supplier_id, terms_text) VALUES
 (${q(o)}, ${q(s(1))}, 'Net 30. Returns accepted within 14 days for unopened items. Expedite fee applies under 48 hours.')
ON CONFLICT (org_id, supplier_id) DO NOTHING;
INSERT INTO company_settings (org_id, currency, low_stock_threshold, approval_required_above_cents)
VALUES (${q(o)}, 'USD', 10, 50000)
ON CONFLICT (org_id) DO NOTHING;
INSERT INTO company_playbooks (org_id, reorder_rules, receiving_notes, signoff_steps, updated_by)
VALUES (${q(o)}, 'Reorder when on-hand is at or below reorder point. Prefer primary supplier.', 'Count on receipt and record damaged units in note.', 'Manager approves POs above $500.', 'seed')
ON CONFLICT (org_id) DO NOTHING;
`.trim();
}
