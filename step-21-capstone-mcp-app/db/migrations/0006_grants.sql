REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  suppliers, categories, products, stock_movements,
  purchase_orders, purchase_order_items, supplier_terms,
  company_settings, company_playbooks, audit_log
  TO stockroom_app;
