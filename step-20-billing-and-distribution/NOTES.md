https://learn-mcp-step-20.tryfrelancer23.workers.dev/mcp

# Step 20 notes: billing and distribution

## What I built

- **Plans** (`src/billing/plans.ts`): Free 100, Pro 2,000 and Team 10,000 tool calls per company per month.
- **Plan check on every call** (`src/security/guard.ts`, `src/billing/usage.ts`): the company's plan comes from Neon and its count from a Durable Object named from the company ID. If the plan can't be read, nothing runs.
- **Stripe** (`src/billing/`): Checkout sessions made on the server for admins only; a signed webhook that finds the company from the server's own record, applies each event once and ignores older ones.
- **Queued work** checks the plan again when it runs. A report costs one call per month it reads, and asks first when that is 10% or more of the plan.
- **Screens and listing:** `get_my_plan` with a plan panel, and `DISTRIBUTION.md`. `CHATGPT_LISTING=true` removes every upgrade offer.

## Deploy checklist

Run in this folder. Run Wrangler with `.env.cloudflare` loaded (e.g. `node --env-file=.env.cloudflare ./node_modules/wrangler/bin/wrangler.js ...`), because this machine's default Wrangler OAuth login is a different Cloudflare account (`mcp-apps`), while Step 20 lives in `tryfrelancer23`.

1. Neon: create the `step-20` branch, put its owner string in `.env.step-20`, then `npm run db:migrate:step`, `npm run db:connector:step`, `npm run db:check:step`.
2. Dedicated database: `npm run db:migrate:enterprise` (it needs migration 0020 too).
3. `npx wrangler hyperdrive create learn-mcp-step-20 --connection-string="<from .env.connector-step-20>" --caching-disabled`, then put the ID in `wrangler.jsonc` in place of `STEP20_SHARED_HYPERDRIVE_ID`. Check that the `HYPERDRIVE_ENTERPRISE` ID is yours.
4. `npx wrangler d1 migrations apply DB --remote`
5. `npx wrangler queues create` for `learn-mcp-step-20-order-imports`, `-order-imports-dlq`, `-events` and `-events-dlq`, if they don't exist.
6. Stripe test mode: create monthly prices for Pro ($19) and Team ($79); put the `price_...` IDs in `wrangler.jsonc`.
7. Stripe webhook to `/stripe/webhook` with: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `customer.subscription.updated`, `customer.subscription.deleted`.
8. `npx wrangler secret put` for `BETTER_AUTH_SECRET`, `CONFIRMATION_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`.
9. `npm run deploy`, then `npm run smoke -- https://learn-mcp-step-20.tryfrelancer23.workers.dev`.

Run log (facts from this deployment):
- Items 1–2 done on both Neon databases: migration `0020_billing` applied, `stockroom_app` connector role set via `db:connector:step` and `db:connector:enterprise`, and `db:check:step` / `db:check:enterprise` both passed (forced RLS, no `BYPASSRLS`).
- Item 3 adapted for the Cloudflare free-plan limit of 10 Hyperdrive configs: 9 configs are bound to Steps 16–19 / 18-staging and only `a1ef99f9198549fa9ba6652b5a795b94` was unbound. That config (still named `learn-mcp-step-20-enterprise` in Cloudflare) was repointed to the Step 20 shared database (`ep-old-wildflower...`) with `stockroom_app` and caching disabled, and both `HYPERDRIVE` and `HYPERDRIVE_ENTERPRISE` in `wrangler.jsonc` point to it. Result: shared-tier companies (no `tenants` row) work normally; the dedicated enterprise database (`ep-dark-forest...`, a separate cluster) is migrated to `0020` but is not connected by its own Hyperdrive config, so do not move a company to a dedicated tier (`HYPERDRIVE_ENTERPRISE`) on this deployment unless a separate Hyperdrive config for `.env.enterprise` is created first.
- Items 4–5: `wrangler.jsonc` already matched `learn-mcp-step-20-auth` D1 (`4e438034-...`) and `learn-mcp-step-20-settings` KV (`0e589a1e...`) in `tryfrelancer23`. Remote D1 migrations `0001_auth` and `0002_rate_limit` applied; all four queues created.
- Items 6–8 done: in Stripe **test-mode** sandbox `stockroom mcp` (`acct_1UsgfkLNuAsYbGYz`, `livemode: false`), created monthly USD prices Pro $19 (`price_1UsgswLNuAsYbGYzmeBfwwm9` in `STRIPE_PRICE_PRO`) and Team $79 (`price_1UsgsyLNuAsYbGYzDcru4yXZ` in `STRIPE_PRICE_TEAM`), and webhook `we_1UsgszLNuAsYbGYzuZ6ssI5U` to `https://learn-mcp-step-20.tryfrelancer23.workers.dev/stripe/webhook` with the four listed events. All four secrets (`BETTER_AUTH_SECRET`, `CONFIRMATION_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`) were uploaded via `wrangler secret put` (piped via stdin, never printed) and verified present on the deployed Worker.
- Item 9 done: `compatibility_date` kept at `"2026-12-06"` because pinned Wrangler 4.170.0 (`workerd 1.20261129.1`) rejects later dates. Redeployed `learn-mcp-step-20` at `https://learn-mcp-step-20.tryfrelancer23.workers.dev` with DO classes `UserState` and `CompanyUsage`, Workflow `learn-mcp-step-20-sales-report`, KV, D1, Hyperdrive, AI and all four queues bound and the Stripe price vars set; all five smoke checks passed after redeploy.
- Seeding: the Claude connector signed in as `zainab` (admin of `zainab's company`, `CaHVAn2SnZjZfUqgZsGe6c7ZIYnJrunY`) and ChatGPT as `Ali` (admin of `Ali's company`, `0Kb81GCok4lmfs3yGk3Cb9z2dkqUMvLP`), so each client is connected to a different company. Ran `db:seed:step` and `embed:step ... standard` for both company IDs in the shared Neon database so both clients test as an admin of a seeded company with independent per-company usage quotas.
- `CHATGPT_LISTING` kept at `"false"` for the manual `B1`–`B6` pass so upgrade links appear in ChatGPT as well as Claude; set it to `"true"` only if/when disabling upgrade prompts for a ChatGPT directory listing (`DISTRIBUTION.md` calls for `CHATGPT_LISTING=true` for a ChatGPT directory listing).
- Reset-date fix after Claude `B5`: `monthResetDate` and `CompanyUsage` returned the 1st of the current month (`YYYY-MM-01`) instead of the next month's 1st. Both now use `monthResetDate` to compute the 1st of the next UTC month, with regression tests added in `test/billing.test.ts`. Redeployed Worker version `f8a5ca1b-2cc1-40f7-a5c9-95ac5167d8a1`: all four secrets verified still present and all five smoke checks passed. Local typecheck, architecture check and billing/architecture tests passed; two full `npm test` runs passed 954/955 each, with only the load-sensitive 120-reads-per-minute burst test in `test/hardening.test.ts` exceeding its 30s timeout under parallel load on this machine (passes when its file runs alone).

- Manual pass scope and screenshots: learner reported Claude `B1`–`B5` and ChatGPT `B1`, `B3`, `B4` and `B5` passing, recorded in `evals/MANUAL.md`; `B2` (ChatGPT) and `B6` left blank by learner choice. Four screenshots (`claude.png`, `claude-upgrade.png`, `chatgpt.png`, `chatgpt-upgrade.png`) saved in this folder.

## Known limits

- No self-service cancel or plan change. A second checkout cancels the old subscription, without handling proration.
- A redelivered import batch can be counted twice against the allowance.

## Practice questions

<!-- Practice: 1 _, 2 _, 3 _, 4 _, 5 _, 6 _, 7 _, 8 _, 9 _, 10 _ -->

## Reflection

<!-- Three lines, in your own words: what I learned, what was hard and how I got past it, what I will learn next on my own. -->

what I learned: i learned about how billing actually works in mcps
what was hard and how I got past it: nothing was hard
what I will learn next on my own: i will now built my final stockroom capstone mcp app