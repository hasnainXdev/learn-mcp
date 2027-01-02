# Architecture: the boundaries every change must stay inside

When coding agents write most of the changes, nobody reads every line. So the shape of the server is written down here, and `scripts/check-architecture.sh` (run by CI on every push, and by you with `npm run check:architecture`) fails any change that crosses a boundary. The tests are the proof that the server is right; this check is the fence that keeps a change from quietly taking the proof away.

**Who changes these rules.** You do. An agent may propose a change to a rule, but **never change a rule and the code it governs in the same commit**: change the rule first, on its own, with a reason below, then the code.

## The map

```
src/index.ts          the Worker's entry: routes /mcp, sign-in pages, /health, discovery CORS
src/mcp-auth.ts       verifies the token, re-checks D1 membership per request, builds the identity
src/identity.ts       ORG_CLAIM, roleOf, getIdentity: the verified company, person and role
src/server.ts         builds the McpServer (the only place that does) and registers everything
src/security/         the gate every tool goes through: scopes, confirmations, audit, untrusted marks
src/tools/            one file per tool; thin: validate, call a module, shape the answer
src/db.ts             the ONLY place that imports pg or opens a transaction: forTenant, inTenantTransaction
src/tenant.ts         the ONLY place that calls set_config and builds tenant-scoped KV / object names
src/settings.ts       the ONLY place that touches the settings cache in Workers KV
src/resources.ts      supplier terms and product catalog resources
src/prompts.ts        weekly_stock_check starter prompt
src/skills/           weekly-reorder-review skill and per-company playbook
src/widgets/          MCP App resource registration and built screen HTML
widgets/              React screens (browser code): never touch a database or a secret
db/migrations/        schema, forced RLS, connector role and least-privilege grants
src/log.ts            the ONLY place that writes to the console (structured, no secrets)
src/observability.ts  spans around tool calls and database work
```

## The rules (what the check enforces)

| # | Rule | Why |
| --- | --- | --- |
| R1 | Only `src/db.ts` imports the Postgres driver (`pg`). Type-only imports are fine | One door to the database means one place that sets the company, so row-level security always knows whose rows a query may see |
| R2 | Only `src/db.ts` opens or ends a transaction (`BEGIN`, `COMMIT`, `ROLLBACK`) | The company is set per transaction; a transaction opened elsewhere would not set it |
| R3 | Only `src/tenant.ts` calls `set_config` to set the tenant | Same reason: one helper, a bound parameter, `is_local = true` |
| R4 | Tools and widgets never use a bare connection (`withClient`) or import `db` for anything but `forTenant` and `withDatabaseErrors` | A tool that opens its own connection can skip the tenant |
| R5 | KV keys are built by the tenant helpers (`tenantKey`), never written as a string in the call | Two companies can never share an entry |
| R6 | Only `src/settings.ts` touches the settings cache | One place to get the key and the expiry right |
| R7 | No tool's **input** has an `orgId`, `userId` (or `org_id`, `user_id`, tenant or company id) field | The company and person come from the verified token only; ids in answers are allowed |
| R8 | `BETTER_AUTH_SECRET` is read only in `src/auth.ts` | Fewer places that can leak or misuse the auth signing secret |
| R9 | `CONFIRMATION_KEY` is read only in `src/security/confirm.ts` | The confirmation seal has one owner |
| R10 | No code forwards a user's token (`authInfo.token`) | Token passthrough is forbidden by the MCP spec |
| R11 | Only `src/log.ts` and the built widget bundle write to the console | One function decides what is safe to log |
| R12 | Only `src/server.ts` builds the `McpServer` | So every tool is registered behind the gate (`secureTools`) |
| R13 | No screen puts text into the page as HTML (`dangerouslySetInnerHTML`, `innerHTML =`, `insertAdjacentHTML`) | Text from data must stay text |

## What the check cannot catch

It reads text, so it is a fence and not a proof: it does not see the same thing under another name (a re-export in an allowed file), a rule broken *inside* an allowed file (for example `db.ts` opening a transaction without setting the tenant), or code outside the folders it searches. The proof for those is in the tests: `test/inventory.test.ts` runs against real Postgres with forced row-level security, and `npm test` runs them in the Workers runtime. `scripts/` and `test/` may use the driver and read secrets: they are not the Worker.

## Rule changes

| Date | Change | Reason |
| --- | --- | --- |
| 2027-01-01 | First version: 13 rules for the Stockroom Inventory capstone | Step 21 |
