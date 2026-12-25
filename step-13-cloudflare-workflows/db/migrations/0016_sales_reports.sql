-- Migration 0016: sales reports (step 13, Workflows).
--
-- start_sales_report records ONE row here and starts a Cloudflare Workflow run whose id is
-- run_id. The Workflow saves its progress in this row as it goes (current_step), stores the
-- finished report as JSON, waits for an admin's approval, and then publishes it. The row is
-- what the status tool reads, so the answer never depends on which copy of the Worker is asked.
--
-- status: running -> awaiting_approval -> published, or it ends as
--   refused  (the starter or the approver lost the right before publishing),
--   expired  (nobody approved within the wait), or
--   failed   (a step still failed after its retries).
--
-- Every step of the Workflow writes with an UPDATE that gives the same result when it runs
-- twice (a retry), and the report is saved by run_id, so a retried step never makes a second report.
--
-- Under the same two locks as every business table: forced row-level security, with both
-- USING and WITH CHECK.

CREATE TABLE reports (
  org_id         text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  run_id         text        NOT NULL CHECK (run_id ~ '^[0-9a-f-]{36}$'),
  user_id        text        NOT NULL CHECK (user_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  period_from    date        NOT NULL,
  period_to      date        NOT NULL,
  status         text        NOT NULL DEFAULT 'running'
                             CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  current_step   text        NOT NULL DEFAULT 'starting' CHECK (length(current_step) <= 100),
  report         jsonb,
  reason         text        CHECK (reason IS NULL OR length(reason) <= 400),
  approved_by    text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  published_at   timestamptz,
  PRIMARY KEY (org_id, run_id),
  CHECK (period_from <= period_to)
);

ALTER TABLE reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE reports FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON reports
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- A report is added and then updated as its run moves on; nothing is deleted.
GRANT SELECT, INSERT, UPDATE ON reports TO stockroom_app;
