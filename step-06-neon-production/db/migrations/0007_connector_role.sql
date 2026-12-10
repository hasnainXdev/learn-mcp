-- Migration 0007: the connector role, the one login the Worker uses.
--
-- TWO ROLES. The owner (neondb_owner on Neon) runs migrations and owns every
-- table. The connector (stockroom_app, created here) is what the Worker logs in
-- as through Hyperdrive. It can read and write business rows and nothing else.
-- If the Worker's login leaks, the damage stops at "rows of these tables": no
-- DROP, no ALTER, no TRUNCATE, no new tables, no new roles.
--
-- WHY SQL AND NOT THE NEON CONSOLE. A role made in the console or the API joins
-- neon_superuser, which has BYPASSRLS: it would skip every row-level security
-- policy (next migrations). A role made with CREATE ROLE gets only what is
-- granted below.
--
-- NO PASSWORD HERE. A migration is committed to a public repo, so it can never
-- hold a secret. The role starts with no password, which means nobody can log
-- in as it. `npm run db:connector:step` sets a random one and saves the
-- connection string in a git-ignored file.

DO $$
DECLARE
  role_row pg_roles%ROWTYPE;
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app
      LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT;
  END IF;

  -- If the role already existed (someone made it by hand), do not trust it:
  -- stop unless it really is the safe kind of role. A failed migration rolls back.
  SELECT * INTO role_row FROM pg_roles WHERE rolname = 'stockroom_app';
  IF role_row.rolsuper OR role_row.rolbypassrls OR role_row.rolcreaterole
     OR role_row.rolcreatedb OR role_row.rolreplication THEN
    RAISE EXCEPTION 'Role stockroom_app already exists with powers it must not have (superuser, bypassrls, createrole, createdb or replication). Drop it and run this migration again.';
  END IF;
END
$$;

-- Nobody may create objects in these schemas but the owner. (Newer Postgres
-- already does this for public; stating it keeps it true on every version.)
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA staging FROM PUBLIC;

GRANT USAGE ON SCHEMA public  TO stockroom_app;
GRANT USAGE ON SCHEMA staging TO stockroom_app;

-- Read and write the business tables. There is no TRUNCATE, REFERENCES or
-- TRIGGER right, and the role owns nothing. The id columns are "GENERATED ALWAYS
-- AS IDENTITY", which an INSERT fills in without any extra right on a sequence.
GRANT SELECT, INSERT, UPDATE, DELETE ON
  customers, categories, products, orders, order_items
  TO stockroom_app;

-- The original spreadsheet is read-only evidence for compare_designs.
GRANT SELECT ON staging.flat_sales TO stockroom_app;

-- Deliberately NOT granted: schema_migrations (the runner's bookkeeping) and the
-- staging.sales_1nf, orders_2nf and order_lines_2nf tables. They hold the
-- sample data from before there were companies (no org_id), so no company's
-- sign-in has any business reading them.
