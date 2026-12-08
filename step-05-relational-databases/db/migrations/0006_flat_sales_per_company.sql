-- 0006_flat_sales_per_company.sql
--
-- Gives the flat spreadsheet an owner. Until now staging.flat_sales was one
-- shared sample with no company on it, which is fine for learning normal forms
-- but wrong for a tool: a tool that reads it would show the same rows to every
-- company. Every business row belongs to one company (org_id), the flat
-- spreadsheet included, so each company has its own copy of the history it
-- imported, and the compare_designs tool can set a company's spreadsheet next to
-- that same company's normalized tables.
--
-- The existing rows belong to the demo company, like the data in 0005.
-- scripts/seed-company.ts copies the spreadsheet along with the rest.
--
-- The 1NF and 2NF working tables (sales_1nf, orders_2nf, order_lines_2nf) are
-- the scaffolding of the migrations, not something a tool reads, so they stay
-- as they are.

ALTER TABLE staging.flat_sales ADD COLUMN org_id text;

UPDATE staging.flat_sales SET org_id = 'demo-stockroom';

ALTER TABLE staging.flat_sales
  ALTER COLUMN org_id SET NOT NULL,
  ADD CONSTRAINT flat_sales_org_id_check CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  -- Two companies can both have an order 1001, so the company is part of the key.
  DROP CONSTRAINT flat_sales_pkey,
  ADD PRIMARY KEY (org_id, order_id, line_no);
