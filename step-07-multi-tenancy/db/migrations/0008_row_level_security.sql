-- Migration 0008: row-level security, so the DATABASE enforces "one company, its
-- own rows" and not only the WHERE clauses in our code (book lessons 19.8, 19.9).
--
-- Until now every tool added `WHERE org_id = $1` by hand. One forgotten filter
-- in one future query would show a company another company's rows. A policy
-- makes Postgres add the filter itself, to every query, whatever the code says.
-- The code keeps its own filters: two guards, one behind the other.
--
-- HOW IT WORKS. The Worker starts each tool call's transaction by setting
--   set_config('app.tenant_id', <the company from the verified token>, true)
-- (see src/tenant.ts and forTenant in src/db.ts). The policy below compares
-- every row's org_id with that setting:
--   USING       which rows a query may SEE, UPDATE or DELETE
--   WITH CHECK  which rows it may WRITE (INSERT, or the new value in an UPDATE)
-- A query that sets no company gets current_setting(..., true) = NULL, and
-- "org_id = NULL" is never true, so it sees nothing and may write nothing: the
-- database FAILS CLOSED.
--
-- Both clauses are spelled out on purpose. A policy with no WITH CHECK would
-- reuse USING for writes and be safe too, but a policy whose WITH CHECK is
-- written as `true` lets a company write rows for another company, and nothing
-- in the policy's USING would show it. The tests plant exactly that bug.
--
-- The policy is for ALL roles (no "TO stockroom_app"). FORCE makes it apply to the
-- table's owner too; a policy for the connector alone would hide every row from
-- the owner's own seed and migration scripts, which therefore set the company the
-- same way (scripts/seed-lib.ts). Two roles still skip it, by design of
-- Postgres: a superuser, and any role with BYPASSRLS. That is why the connector is
-- NOBYPASSRLS (migration 0007), and why a test reads rolbypassrls.

ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON customers
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON categories
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON products
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON orders
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON order_items
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON staging.flat_sales
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The staging tables sales_1nf, orders_2nf and order_lines_2nf have no org_id (they
-- are the sample data from before there were companies), so there is nothing for a
-- policy to compare. They are protected the other way: the connector has no right
-- to read them (migration 0007).

-- TRUNCATE. Row-level security does not apply to TRUNCATE: it empties a whole table
-- whatever the policies say. So nobody who can reach the data may hold the right.
-- The connector never had it. The owner holds every right on its own tables by
-- default, so take TRUNCATE away from the owner (and PUBLIC) too, on every table
-- there is now, and for every table created from now on. The owner can still
-- change the schema, and can give the right back deliberately, but cannot do it by
-- accident. (Neon also grants its neon_superuser group rights on new tables; the
-- owner belongs to that group, so the right is taken from the group as well.)
DO $$
DECLARE
  t record;
BEGIN
  FOR t IN SELECT schemaname, tablename FROM pg_tables WHERE schemaname IN ('public', 'staging') LOOP
    EXECUTE format('REVOKE TRUNCATE ON TABLE %I.%I FROM PUBLIC', t.schemaname, t.tablename);
    EXECUTE format('REVOKE TRUNCATE ON TABLE %I.%I FROM CURRENT_USER', t.schemaname, t.tablename);
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'neon_superuser') THEN
      EXECUTE format('REVOKE TRUNCATE ON TABLE %I.%I FROM neon_superuser', t.schemaname, t.tablename);
    END IF;
  END LOOP;
END
$$;

-- For tables created later by this role: no TRUNCATE for the owner by default either.
ALTER DEFAULT PRIVILEGES REVOKE TRUNCATE ON TABLES FROM CURRENT_USER;
