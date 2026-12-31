-- Migration 0018: events (step 15).
--
-- THE TRANSACTIONAL OUTBOX. When an order is created, the event about it is written to
-- event_outbox in the SAME transaction as the order. So an order that rolls back never sends
-- an event, and an order that commits always has its event, even if everything after the commit
-- (the queue, a webhook) fails. A queue message afterwards only NUDGES delivery.
--
--   event_outbox        the events themselves: the source of truth for poll and list_recent_events.
--                       seq is the cursor a client resumes from. dedupe_key makes one-per-month
--                       events (the threshold) happen once, however many orders cross it.
--   event_subscriptions webhook subscriptions (events/subscribe). The signing secret is stored
--                       ENCRYPTED (src/events/webhook.ts); a poll subscription needs no row.
--   event_deliveries    one row per (event, webhook subscription), made in the same transaction as
--                       the event, so each delivery has its own state and attempt count.
--
-- Under the same two locks as every business table: forced row-level security, with USING and WITH CHECK.

CREATE TABLE event_outbox (
  org_id      text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  seq         bigint      GENERATED ALWAYS AS IDENTITY,
  event_id    text        NOT NULL CHECK (event_id ~ '^evt_[0-9a-f-]{36}$'),
  name        text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  dedupe_key  text        CHECK (dedupe_key IS NULL OR length(dedupe_key) <= 100),
  data        jsonb       NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, seq),
  UNIQUE (org_id, event_id)
);
CREATE UNIQUE INDEX event_outbox_dedupe ON event_outbox (org_id, name, dedupe_key) WHERE dedupe_key IS NOT NULL;

CREATE TABLE event_subscriptions (
  org_id      text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  sub_id      text        NOT NULL CHECK (sub_id ~ '^[0-9a-f]{32}$'),
  user_id     text        NOT NULL CHECK (user_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  name        text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  url         text        NOT NULL CHECK (url ~ '^https://' AND length(url) <= 500),
  secret_enc  text        NOT NULL,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, sub_id)
);

CREATE TABLE event_deliveries (
  org_id        text        NOT NULL,
  seq           bigint      NOT NULL,
  sub_id        text        NOT NULL,
  status        text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed')),
  attempts      integer     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error    text        CHECK (last_error IS NULL OR length(last_error) <= 200),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  delivered_at  timestamptz,
  PRIMARY KEY (org_id, seq, sub_id),
  FOREIGN KEY (org_id, seq) REFERENCES event_outbox (org_id, seq),
  FOREIGN KEY (org_id, sub_id) REFERENCES event_subscriptions (org_id, sub_id) ON DELETE CASCADE
);

ALTER TABLE event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_outbox FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON event_outbox
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE event_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_subscriptions FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON event_subscriptions
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE event_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_deliveries FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON event_deliveries
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- An event is added and never changed or removed. A subscription is added, refreshed, and
-- removed (unsubscribe, or when its person leaves the company). A delivery is added and updated.
GRANT SELECT, INSERT ON event_outbox TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON event_subscriptions TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON event_deliveries TO stockroom_app;
