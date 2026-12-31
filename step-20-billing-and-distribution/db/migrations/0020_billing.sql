-- Migration 0020: plans, Stripe Checkout sessions, processed events and usage (step 20).
--
-- Three plans are defined in src/billing/plans.ts; the company's current plan, the
-- Checkout sessions the server created, and the Stripe events it has applied live here.
-- Every business table carries org_id, has forced row-level security with USING and
-- WITH CHECK on current_setting('app.tenant_id', true), and grants only what the
-- connector role (stockroom_app, no BYPASSRLS) needs.
--
-- The one exception is public.lookup_checkout_company(): a Stripe webhook has no
-- signed-in company, so RLS hides the session and subscription rows. This narrow
-- SECURITY DEFINER function returns at most one (org_id, plan) for an exact cs_...
-- or sub_... reference, only when stockroom_app is logged in (session_user: inside a
-- SECURITY DEFINER function current_user is the owner). Forced RLS covers the owner
-- too, so each table has one SELECT policy for the owner alone that shows only the
-- row matching the reference the function was given.
-- The webhook then sets the tenant with the step 6 helper before writing to
-- company_plans or processed_stripe_events.

CREATE TABLE company_plans (
  org_id                 text        PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  plan                   text        NOT NULL CHECK (plan IN ('free', 'pro', 'team')),
  status                 text        NOT NULL CHECK (status IN ('active', 'canceled')),
  stripe_customer_id     text        CHECK (stripe_customer_id IS NULL OR length(stripe_customer_id) <= 128),
  stripe_subscription_id text        CHECK (stripe_subscription_id IS NULL OR length(stripe_subscription_id) <= 128),
  -- Stripe's event.created (unix seconds) of the last change applied to this row. An
  -- older event arriving late must not undo a newer plan change.
  last_event_created     bigint      NOT NULL DEFAULT 0,
  changed_at             timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE company_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_plans FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_plans
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE ON company_plans TO stockroom_app;

-- Written only by request_upgrade (for the signed-in owner/admin), read by the
-- webhook through lookup_checkout_company(). No status or personal data lives here.
CREATE TABLE checkout_sessions (
  org_id        text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  session_id    text        PRIMARY KEY CHECK (session_id ~ '^cs_[A-Za-z0-9_-]{8,128}$'),
  plan          text        NOT NULL CHECK (plan IN ('pro', 'team')),
  created_by    text        NOT NULL CHECK (created_by ~ '^[A-Za-z0-9_-]{1,64}$'),
  created_at    timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE checkout_sessions FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON checkout_sessions
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT ON checkout_sessions TO stockroom_app;

-- Idempotency: one row per Stripe event ID per company, so a redelivered event
-- changes the plan only once.
CREATE TABLE processed_stripe_events (
  org_id          text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  event_id        text        NOT NULL CHECK (event_id ~ '^evt_[A-Za-z0-9_-]{8,128}$'),
  event_created   bigint      NOT NULL CHECK (event_created >= 0),
  applied_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id)
);

ALTER TABLE processed_stripe_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE processed_stripe_events FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON processed_stripe_events
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT ON processed_stripe_events TO stockroom_app;

CREATE POLICY billing_lookup ON checkout_sessions FOR SELECT TO CURRENT_USER
  USING (session_id = current_setting('app.billing_reference', true));
CREATE POLICY billing_lookup ON company_plans FOR SELECT TO CURRENT_USER
  USING (stripe_subscription_id = current_setting('app.billing_reference', true));

CREATE FUNCTION public.lookup_checkout_company(p_reference text)
RETURNS TABLE (org_id text, plan text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
#variable_conflict use_column
BEGIN
  IF session_user <> 'stockroom_app' THEN
    RETURN;
  END IF;
  PERFORM set_config('app.billing_reference', p_reference, true);
  IF left(p_reference, 3) = 'cs_' THEN
    RETURN QUERY SELECT s.org_id, s.plan FROM public.checkout_sessions s WHERE s.session_id = p_reference LIMIT 1;
  ELSIF left(p_reference, 4) = 'sub_' THEN
    RETURN QUERY SELECT p.org_id, p.plan FROM public.company_plans p WHERE p.stripe_subscription_id = p_reference LIMIT 1;
  END IF;
  PERFORM set_config('app.billing_reference', '', true);
END
$$;
REVOKE ALL ON FUNCTION public.lookup_checkout_company(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lookup_checkout_company(text) TO stockroom_app;
