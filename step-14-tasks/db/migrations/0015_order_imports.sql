-- Migration 0015: bulk order imports (step 12, Queues).
--
-- bulk_import_orders records ONE row in `imports` and puts the CSV rows on a queue.
-- The queue consumer writes one row in `import_rows` for every CSV row it handles:
-- 'done' (with the order it created) or 'failed' (with a reason). That table is what
-- makes the consumer safe to repeat: the queue delivers a message at least once, and a
-- row that already has a line here is skipped, so a repeat never makes a second order.
-- The order and its import_rows line are written in the SAME transaction.
--
-- An import is finished when every row has a line, or when it was refused
-- (refused_reason is set: the person who started it lost their right to import).
--
-- Under the same two locks as every business table: forced row-level security, with
-- both USING and WITH CHECK.

CREATE TABLE imports (
  org_id         text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  import_id      text        NOT NULL CHECK (import_id ~ '^[0-9a-f-]{36}$'),
  user_id        text        NOT NULL CHECK (user_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  total_rows     integer     NOT NULL CHECK (total_rows BETWEEN 1 AND 5000),
  batches        integer     NOT NULL CHECK (batches >= 1),
  refused_reason text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE import_rows (
  org_id     text        NOT NULL,
  import_id  text        NOT NULL,
  row_no     integer     NOT NULL CHECK (row_no >= 1),
  outcome    text        NOT NULL CHECK (outcome IN ('done', 'failed')),
  order_id   integer,
  reason     text        CHECK (reason IS NULL OR length(reason) <= 400),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id),
  -- A done row has its order and no reason; a failed row has a reason and no order.
  CHECK ((outcome = 'done' AND order_id IS NOT NULL AND reason IS NULL)
      OR (outcome = 'failed' AND order_id IS NULL AND reason IS NOT NULL))
);

ALTER TABLE imports     ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports     FORCE  ROW LEVEL SECURITY;
ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_rows FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON imports
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON import_rows
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- An import is updated only to refuse it; its rows are added to, never changed. Nothing is deleted.
GRANT SELECT, INSERT, UPDATE ON imports TO stockroom_app;
GRANT SELECT, INSERT ON import_rows TO stockroom_app;
