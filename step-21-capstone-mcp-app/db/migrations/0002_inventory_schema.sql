CREATE TABLE IF NOT EXISTS suppliers (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  lead_time_days INTEGER NOT NULL DEFAULT 7 CHECK (lead_time_days >= 0),
  payment_terms TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id)
);

CREATE TABLE IF NOT EXISTS categories (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS products (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  sku TEXT NOT NULL,
  name TEXT NOT NULL,
  category_id TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  unit_cost_cents INTEGER NOT NULL CHECK (unit_cost_cents >= 0),
  reorder_point INTEGER NOT NULL DEFAULT 0 CHECK (reorder_point >= 0),
  stock_on_hand INTEGER NOT NULL DEFAULT 0,
  unit TEXT NOT NULL DEFAULT 'ea',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, id)
);
CREATE INDEX IF NOT EXISTS products_org_stock_idx ON products (org_id, stock_on_hand);

CREATE TABLE IF NOT EXISTS stock_movements (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('receipt', 'issue', 'adjustment')),
  quantity INTEGER NOT NULL CHECK (quantity <> 0),
  note TEXT NOT NULL DEFAULT '',
  actor_user_id TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, id)
);
CREATE INDEX IF NOT EXISTS stock_movements_org_time_idx ON stock_movements (org_id, occurred_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS purchase_orders (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'approved', 'cancelled', 'received')),
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  approved_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, id)
);
CREATE INDEX IF NOT EXISTS purchase_orders_org_created_idx ON purchase_orders (org_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS purchase_order_items (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  purchase_order_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_cost_cents INTEGER NOT NULL CHECK (unit_cost_cents >= 0),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, purchase_order_id) REFERENCES purchase_orders (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, id)
);

CREATE TABLE IF NOT EXISTS supplier_terms (
  org_id TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  terms_text TEXT NOT NULL,
  PRIMARY KEY (org_id, supplier_id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, id)
);
