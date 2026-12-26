https://learn-mcp-step-15.codewithhasnainbro.workers.dev/mcp

# Step 15 notes: Events

## What I built

- Two events: `order.created` (order id, date, customer NAME, units, total) and `sales.threshold_reached` (month, total, threshold). No phone, address, email or customer id in either: a client that wants more calls a tool, which checks who is asking.
- **Transactional outbox** (migration `0018`): `createOrder` writes the event into `event_outbox` in the same transaction as the order, from every way an order is made (`create_order`, `submit_draft`, a bulk-import row). A rolled-back order sends nothing, and a committed order always has its event, even if the queue or a webhook fails afterwards.
- The Events extension (`io.modelcontextprotocol/events`) is advertised in `server/discover`, with `events/list`, `events/poll`, `events/subscribe` and `events/unsubscribe`. Delivery modes: **poll** (cursor-based, stateless) and **webhook**. **Push** (`events/stream`) is not offered: it needs a connection held open, which a stateless Worker does not do, so no event type lists it.
- **Webhooks**: the subscriber's URL is checked by the server itself (https only, default port, no credentials, no IP address, no `localhost`, no single-word host, none of the private suffixes), the endpoint must answer a signed verification challenge before anything is saved, redirects are never followed, and every call is signed (Standard Webhooks: `webhook-id` = the event id, `webhook-timestamp`, `webhook-signature`). The signing secret is stored encrypted (AES-GCM, key made from the Worker's own secret) and is never returned.
- **Delivery through a queue**: a small "deliver for this company" message goes to a new `EVENTS` queue after the order commits (with the tenant envelope). The consumer sends the pending deliveries, retries failures (5 attempts, growing delay) and a dead-letter queue marks what is left as failed. `create_order` never waits for a webhook.
- `list_recent_events` is the fallback for clients without the extension. It reads the same outbox as `events/poll` (newest first, or after a cursor). For a threshold event it points to `generate_sales_report` for that month and `show_report_task`, which is the example flow from an event to a report task and a screen.
- Migration `0018` adds `event_outbox`, `event_subscriptions` and `event_deliveries` under forced row-level security, like every business table.

## Choices I made

<!-- One or two sentences each, in your words: why an outbox and not sending straight from create_order, why poll and webhook but not push, why subscriptions live in Postgres, why the threshold event is once per month. -->

## Where subscriptions and threshold state live (the trade-off)

The README suggests each user's `UserState` Durable Object or one Durable Object per company. I used **Neon, in the company's own database, under row-level security** for both, for three reasons:

- A company-wide event such as `sales.threshold_reached` must find every subscriber. In Postgres that is one query inside the same transaction that writes the event (`INSERT ... SELECT` from `event_subscriptions`), so the fan-out is decided at the moment of the change and is atomic with it. With one object per user, the server would have to find every subscribed user first and call each object, and a crash in the middle loses part of the fan-out.
- Row-level security and the `org_id` rule apply to subscriptions like any other business row, in both tiers (shared and dedicated).
- The threshold's "already sent" state is a unique key on the outbox (`org_id, name, dedupe_key`, where the key holds the month and the threshold), so it is exactly once even for two orders in two transactions at the same moment, and it needs no second store to keep in step.

What I give up: a Durable Object is strongly consistent and cheap per key, and keeps a hot, tiny piece of state close to the user; Postgres is one more write on every order. The Durable Object is still the right place for per-person counters (the write-call limit, drafts).

## What I found while building it

- `ORDER BY seq` in a query that also selects `seq::text AS seq` sorts by the TEXT alias, so "999" comes after "1000". A test (the newest-first list) caught it; the column is now called `pos`.
- Delivery is at least once. Two nudges can send the same event twice, so every call carries `webhook-id` = the event id; the database only moves a delivery out of `pending` once.
- A webhook URL needs checking twice: when it is subscribed and again before every call, in case a row was changed.
- A removed company member's subscription is deleted at delivery time, and nothing is sent to it (authority at run time).
- Without a DNS lookup a Worker cannot tell that a public NAME points at a private address. The no-redirect rule and Cloudflare's own network limits cover that, and the NOTES say so honestly.
- Support: as of November 2026 the client matrix lists no Events support in Claude and webhook-only support in ChatGPT. So in a chat the way to see the events is `list_recent_events`. The extension's methods are tested against the real Worker (`test/events.test.ts`). A real webhook receiver was not part of the chat test.

## Not built

- Push (`events/stream`).
- A cron sweeper for pending deliveries whose nudge was lost: they are sent by the next nudge for the company. Rows in `event_outbox` are never deleted (a retention job would need a delete permission and a rule).

## Deviations from the usual step setup

- `compatibility_date` stays at `2026-12-06`: the pinned workerd (wrangler 4.170.0) refuses anything later (same as steps 8 to 14).
- Step 15 runs on the second Cloudflare account (`codewithhasnainbro`), like steps 11 to 14. With this step all 10 Hyperdrive configs of that account are used, so step 16 needs a third account or some cleanup (`docs/costs-and-cleanup.md`).
- The tests stand in for the EVENTS queue and for the subscribers' servers (a replaced global `fetch`), so nothing leaves the test run.

## Reflection

<!-- Three lines, in your own words: what I learned, what was hard and how I got past it, what I will learn next on my own. -->
what I learned: i learn what events are and currently won't not working properly as need some some alternative
what was hard and how I got past it: it was simple, and i tested it as same way did in prev steps usings prompts and understanding mechanics
what I will learn next on my own: i will learn security hardening