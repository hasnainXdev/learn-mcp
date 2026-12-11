-- Migration 0010: per-company settings (TENANCY.md, build step 5; book lesson 19.11).
--
-- One row per company holds the company's own rules: the currency it reports in,
-- the month its fiscal year starts, and the sales threshold it cares about. The
-- code is the same for every company; only this row differs. There is NO shared
-- default: a company that has not set its rules has no row, and the tools say so
-- instead of quietly applying someone else's numbers.
--
-- It lives in the company's own database (shared or dedicated, same migration)
-- under the same two locks as every business table: forced row-level security,
-- and a policy with both USING and WITH CHECK.

CREATE TABLE company_settings (
  org_id                  text          PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  -- ISO 4217 code such as USD or PKR.
  currency                text          NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- 1 = January ... 12 = December.
  fiscal_year_start_month smallint      NOT NULL CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold         numeric(14,2) NOT NULL CHECK (sales_threshold >= 0),
  updated_at              timestamptz   NOT NULL DEFAULT now(),
  -- Who last changed it (the signed-in user's id), for the audit trail later.
  updated_by              text          NOT NULL
);

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_settings
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Read and write, but never delete: settings are changed, not removed.
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;
