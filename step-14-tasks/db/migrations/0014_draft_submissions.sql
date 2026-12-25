-- Migration 0014: which order a submitted draft became (step 11, Durable Objects).
--
-- A draft order lives in a Durable Object. submit_draft saves it to Neon with the
-- same create-order logic as create_order and only afterwards clears the draft. If
-- the connection drops between those two moments the user retries, and the retry
-- must not make a second order. So the order and a row here are written in ONE
-- transaction: (company, draft id) -> order number. A retry finds the row, says
-- "already saved as order N" and creates nothing.
--
-- Under the same two locks as every business table: forced row-level security, with
-- both USING and WITH CHECK.

CREATE TABLE draft_submissions (
  org_id     text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  draft_id   text        NOT NULL CHECK (draft_id ~ '^[0-9a-f-]{36}$'),
  order_id   integer     NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, draft_id),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id)
);

ALTER TABLE draft_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE draft_submissions FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON draft_submissions
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Added to, never changed or removed.
GRANT SELECT, INSERT ON draft_submissions TO stockroom_app;
