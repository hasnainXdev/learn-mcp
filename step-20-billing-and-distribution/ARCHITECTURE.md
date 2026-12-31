# Architecture: the boundaries every change must stay inside

When coding agents write most of the changes, nobody reads every line. So the shape of the server is written down here, and `scripts/check-architecture.sh` (run by CI on every push, and by you with `npm run check:architecture`) fails any change that crosses a boundary. The tests are the proof that the server is right; this check is the fence that keeps a change from quietly taking the proof away.

**Who changes these rules.** You do. An agent may propose a change to a rule, but **never change a rule and the code it governs in the same commit**: change the rule first, on its own, with a reason below, then the code.

## The map

```
src/index.ts          the Worker's entry: routes /mcp, sign-in pages, queue batches
src/mcp-auth.ts       verifies the token, builds the identity (company, person, role) once per request
src/server.ts         builds the McpServer (the only place that does) and registers every tool
src/security/         the gate every tool goes through: scopes, confirmations, audit, untrusted marks
src/tools/            one file per tool; thin: validate, call a module, shape the answer
src/db.ts             the ONLY place that talks to Postgres: forTenant / forEnvelope
src/tenant.ts         the ONLY place that builds tenant names (KV keys, Durable Object names) and the set_config SQL
src/settings.ts       the ONLY place that touches the settings cache in KV
src/state/            the per-person Durable Object (draft order, rate limits) and the per-company usage counter
src/billing/          plans, usage gate, Stripe Checkout and webhook (step 20)
src/log.ts            the ONLY place that writes to the console (structured, no secrets)
src/observability.ts  spans around Neon, queue and Workflow calls
src/imports, reports, events, tasks, sales, search, skills, dashboard   the work behind the tools
widgets/              React screens (browser code): never touch a database or a secret
```

## The rules (what the check enforces)

| # | Rule | Why |
| --- | --- | --- |
| R1 | Only `src/db.ts` imports the Postgres driver (`pg`). Type-only imports are fine | One door to the database means one place that sets the company, so row-level security always knows whose rows a query may see |
| R2 | Only `src/db.ts` opens or ends a transaction (`BEGIN`, `COMMIT`, `ROLLBACK`) | The company is set per transaction; a transaction opened elsewhere would not set it |
| R3 | Only `src/tenant.ts` calls `set_config` to set the tenant | Same reason: one helper, a bound parameter, `is_local = true` |
| R4 | Tools, widgets and screens never use a bare connection (`withClient`) or import `db` for anything but `forTenant`, `forEnvelope` and `withDatabaseErrors` | A tool that opens its own connection can skip the tenant |
| R5 | KV keys are built by the tenant helpers (`tenantKey`), never written as a string in the call | Two companies can never share an entry |
| R6 | Only `src/settings.ts` touches the settings cache | One place to get the key and the expiry right |
| R7 | Durable Object names come from `idFromName` only inside `src/state/user-object.ts` and `src/state/company-usage.ts` | One place each builds the name from the verified company, and optionally user |
| R8 | ... and `idFromName` is always given `tenantObjectName(...)`, never a plain string | A name from tool input would let one person reach another's object |
| R9 | No tool's **input** has an `orgId`, `userId` (or `org_id`, `user_id`, tenant or company id) field | The company and person come from the verified token only |
| R10 | `BETTER_AUTH_SECRET` is read only in `src/auth.ts` and `src/events/webhook.ts` | Fewer places that can leak or misuse it |
| R11 | `CONFIRMATION_KEY` is read only in `src/security/confirm.ts` | The confirmation seal has one owner |
| R12 | No code forwards a user's token (`authInfo.token`) | Token passthrough is forbidden by the MCP spec; the tool context holds no token |
| R13 | Only `src/log.ts` writes to the console | One function decides what is safe to log |
| R14 | Only `src/server.ts` builds the `McpServer` | So every tool is registered behind the gate (`secureTools`) |
| R15 | No screen puts text into the page as HTML (`dangerouslySetInnerHTML`, `innerHTML =`) | Text from data must stay text |
| R16 | Stripe keys (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`) are read only in `src/billing/stripe.ts` | Payment credentials have one owner and are never forwarded to a client or a widget |
| R17 | Only `src/billing/webhook.ts` handles `/stripe/webhook` and verifies Stripe's signature | An unsigned event could switch any company to another plan |
| R18 | Only `src/billing/usage.ts` calls `companyUsage` or `consumeCompanyUsage` | One door for the plan check, so no tool can skip the company's limit |

## What the check cannot catch

It reads text, so it is a fence and not a proof: it does not see the same thing under another name (a re-export in an allowed file), a rule broken *inside* an allowed file (for example `db.ts` opening a transaction without setting the tenant), or code outside the folders it searches. The proof for those is in the tests: `test/rls.test.ts`, `test/tenancy/*` and `test/architecture.test.ts` (which also run in CI). `scripts/` and `test/` may use the driver and read secrets: they are not the Worker.

**One documented exception to row-level security (step 20).** A Stripe webhook has no signed-in user, so forced RLS hides the `checkout_sessions` row that pairs a Checkout session ID with its company. `public.lookup_checkout_company(session_id)` is the one narrow lookup allowed by `scripts/security-checks.ts`: it is `SECURITY DEFINER`, sets `search_path = pg_catalog, public`, checks `session_user = 'stockroom_app'`, and returns at most one `(org_id, plan)` row for an exact `cs_` or `sub_` reference. Because forced RLS also covers the owner, `checkout_sessions` and `company_plans` each have one `billing_lookup` policy: SELECT only, for the owner only, matching only that reference. Nothing else in the schema may be `SECURITY DEFINER`. After this lookup, the webhook sets the company with the step 6 helper before touching `company_plans` or `processed_stripe_events`, which are under forced RLS like every other business table.

## Rule changes

| Date | Change | Reason |
| --- | --- | --- |
| 2026-12-30 | First version: 15 rules, drafted from the checks that `test/architecture.test.ts` already made | Step 17 |
| 2026-12-30 | R7 extended to the company-wide usage object; added R16, R17 and R18 for Stripe secrets, the webhook and the usage gate | Step 20 |
