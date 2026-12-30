-- Migration 0019: the audit log (step 16).
--
-- One row for every tool call: WHO (user), WHICH tool, WHEN, and HOW IT ENDED. Never the
-- arguments, never a result, never a token: a row says that Asha called remove_member at 10:42
-- and was refused, not whose address she typed. That keeps the log useful for "who did what"
-- without it becoming a second copy of the company's personal data.
--
-- Append only. The connector role may INSERT and SELECT, and nothing else: it cannot UPDATE or
-- DELETE a row, so a compromised tool cannot tidy up after itself. Under the same two locks as
-- every business table: forced row-level security, with USING and WITH CHECK on the company.
--
--   outcome  ok       the tool ran and succeeded
--            pending  a destructive tool asked the person to confirm first and did nothing yet
--            error    the tool ran and returned an error (bad input, not found, database down)
--            denied   the caller's role does not allow this tool (a 403)
--            limited  the caller used up their calls for the minute
--            failed   the tool threw (a bug): the caller got a plain error

CREATE TABLE audit_log (
  org_id      text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  id          bigint      GENERATED ALWAYS AS IDENTITY,
  user_id     text        NOT NULL CHECK (user_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  tool        text        NOT NULL CHECK (tool ~ '^[a-z][a-z0-9_]{0,63}$'),
  outcome     text        NOT NULL CHECK (outcome IN ('ok', 'pending', 'error', 'denied', 'limited', 'failed')),
  request_id  text        NOT NULL CHECK (length(request_id) <= 64),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id)
);

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit_log
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT ON audit_log TO stockroom_app;
