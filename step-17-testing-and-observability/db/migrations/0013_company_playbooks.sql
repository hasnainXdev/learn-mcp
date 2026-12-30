-- Migration 0013: each company's playbook (step 10, Skills over MCP).
--
-- A playbook is three short pieces of text an admin writes about HOW THIS COMPANY
-- sells: its sales targets, its product terms and its sign-off steps. The server
-- serves them to that company's people inside the company-playbook skill, as quoted
-- data. They are stored as plain text with hard length limits and are never run or
-- interpreted: the text is data about the company, not instructions to the model.
--
-- One row per company, in the company's own database (shared or dedicated), under
-- the same two locks as every business table: forced row-level security, and a
-- policy with both USING and WITH CHECK. A company with no row has no playbook yet,
-- and the skill says so instead of showing anyone else's.

CREATE TABLE company_playbooks (
  org_id        text        PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  sales_targets text        NOT NULL DEFAULT '' CHECK (char_length(sales_targets) <= 600),
  product_terms text        NOT NULL DEFAULT '' CHECK (char_length(product_terms) <= 600),
  signoff_steps text        NOT NULL DEFAULT '' CHECK (char_length(signoff_steps) <= 600),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  -- The admin who last changed it (the signed-in user's id).
  updated_by    text        NOT NULL
);

ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_playbooks
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Changed, never removed.
GRANT SELECT, INSERT, UPDATE ON company_playbooks TO stockroom_app;
