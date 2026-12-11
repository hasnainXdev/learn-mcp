-- Migration 0009: the tenants table, which says where each company's data lives
-- (TENANCY.md, build step 4; book lesson 19.7).
--
-- Most companies are on the "shared" tier: their rows sit in the shared tables
-- under row-level security. A company with its own contract can be moved to the
-- "dedicated" tier: its rows live in its own Neon project, reached through its
-- own Hyperdrive config. The Worker reads this table ONCE per request (in
-- src/db.ts, lookupTenant) to learn which database to use. A company with no row
-- here is on the shared tier, so every company is shared until the operator
-- moves it (npm run tenant:set).
--
-- WHAT THE ROW HOLDS.
--   tier              'shared' or 'dedicated'.
--   database_binding  for a dedicated company, the NAME of its Hyperdrive binding
--                     in wrangler.jsonc (for example HYPERDRIVE_ENTERPRISE). It is
--                     a name, never a connection string: a secret never goes in a
--                     table. The Worker checks the name against its own bindings
--                     (src/tenant-router.ts) and refuses one it does not have.
--
-- WHERE IT LIVES. This table is read before we know which database a company is
-- in, so the authoritative copy is in the SHARED database. Every database gets the
-- same migrations, so the dedicated databases have the table too, and it stays
-- empty there.
--
-- WHO MAY CHANGE IT. Only the owner, from the command line (scripts/set-tenant.ts).
-- The connector may read its own company's row and nothing else, so a tool can
-- never move a company between tiers, and a company can never read another's row.

CREATE TABLE tenants (
  org_id           text        PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  tier             text        NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'dedicated')),
  database_binding text        CHECK (database_binding ~ '^HYPERDRIVE_[A-Z0-9_]{1,40}$'),
  created_at       timestamptz NOT NULL DEFAULT now(),
  -- A dedicated company must name its database, and a shared one must not.
  CONSTRAINT tenants_tier_matches_binding CHECK ((tier = 'dedicated') = (database_binding IS NOT NULL))
);

-- The same two locks as every business table (migration 0008).
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenants
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Read only. There is no INSERT, UPDATE or DELETE right, so no tool and no
-- stolen connector login can move a company to another tier.
GRANT SELECT ON tenants TO stockroom_app;
