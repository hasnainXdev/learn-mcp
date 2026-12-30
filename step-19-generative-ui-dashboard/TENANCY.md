# TENANCY.md: how Stockroom keeps companies apart

A decision record for step 07. It says which isolation model each kind of company gets and why, then lists every place this server touches company data and how each place will get the tenant context. **No code has changed yet**: Part 2 is the plan for the next prompts.

Sources read for this record: the [Neon multitenancy guide](https://neon.com/docs/guides/multitenancy) (last updated 9 Oct 2026), book lessons 18.9, 18.10, 18.12, 18.14, 19.9, 19.10, 19.11 and 19.12, and field guide checklists F7 and F9. Where something below is my own inference rather than a quote of those pages, it says so.

---

## Part 1. The decision

### The three models

- **Shared schema with row-level security (RLS).** One set of tables, every row carries `org_id`, and Postgres adds the company filter itself. This is what steps 5 and 6 built.
- **Schema per tenant.** One Postgres schema (a named set of the same tables) per company, in one database. The connection is pointed at the company's schema.
- **Database per tenant.** A separate database per company. On Neon, the guide says the way to do this is a **separate Neon project** per company, because a project is the equivalent of an "instance": its own compute, its own point-in-time recovery (PITR) and its own region. A second database inside the same project shares compute and PITR scope with the others.

### Comparison

| | Shared schema + RLS | Schema per tenant | Database (Neon project) per tenant |
| --- | --- | --- | --- |
| **Isolation** | The database refuses other companies' rows even when code forgets a filter (book 19.7), as long as RLS is forced, the connector role cannot bypass it and the company is set per transaction. Everything rests on the policy and on code setting the right company (book 19.10). | Isolation depends on the connection being pointed at the right schema every time. A forgotten setting reads whichever schema the connection used last. No policy backs it up. | Strongest: nothing is shared, and a forgotten filter still reads only that company's database. Still depends on the router opening the right connection. |
| **Cost per extra company** | A few rows. | A set of tables per company. | A database or project, usually with its own compute. Neon: idle projects are close to free (scale to zero), but plans cap project counts (the guide says Launch includes 100 projects and Scale 1,000). |
| **Migrations** | One migration, run once. | Run once per schema. Thousands of schemas also make Postgres's own catalog large and slow (book 19.7). | Run once per database, with a ledger per database. Needs a script that walks every tenant database and reports each result (the Neon guide's example uses a per-project workflow). |
| **Noisy neighbours** | One company's heavy queries slow everyone, because compute and tables are shared. Mitigate with statement timeouts (already in `forTenant`), per-company limits and indexes that lead with `org_id`. | Same compute, so the same problem, plus a larger catalog. | Each project has its own compute that scales independently, so a spike affects only that company. |
| **Backups and recovery** | One backup for everyone. Restoring one company means restoring the whole project to a branch and copying that company's rows back out (my inference from how PITR works; the book lists "its own backup schedule" as a reason to move a company out). | Same as shared: backups are per database, not per schema. The Neon guide says this approach also limits instant PITR. | Per-company PITR and per-company backup schedules. |
| **Compliance and residency** | All companies share one region and one set of backups. Export and deletion run through the same RLS rules, by `org_id`. | Same region as the database. Easier export or drop of one schema than shared rows. | Each project can sit in its own region, so a contract that requires data in one country is easy. Export or deletion is a whole-database copy or drop. |
| **What Neon says** | "A common choice… a good starting point", but they still recommend project-per-user if possible, because very large shared tables need more tuning and compliance gets harder as users grow. | "We generally don't recommend this approach for SaaS applications" unless you already know it. | Their recommended design: one project per customer. |
| **Book 19.7** | Start every company here. | Moves one out only for a reason you can write down. | Same rule. |

### Decision

1. **Shared schema with RLS is the default for every company.** Stockroom is signing many small distributors. A project per small company would multiply migrations and run into plan limits, while RLS gives a database-enforced guard for the price of a few rows. We accept the Neon guide's warning that shared tables need more tuning as they grow, and answer it with `org_id`-first indexes, the statement timeout in `forTenant` and per-company limits (steps 11 and 20).
2. **A dedicated Neon database is the "enterprise" tier**, for companies like the large retailer that insists on its own database. We create it as **its own Neon project**, not as a second database in the shared project. A second database in the same project would still share compute, so the noisy-neighbour and backup benefits would be lost. (If you read "dedicated Neon database" in the README as "a database inside the shared project", say so and I will change this record.)
   **Capacity and cost.** The Neon plan is limited, so this is a deliberate spend of one project, not a habit.
   - Only **one** extra project is needed for the whole bootcamp. Later steps do not add projects: they use branches inside it, the same way the shared project uses `step-NN` branches.
   - Idle Neon projects cost close to nothing because they scale to zero (Neon multitenancy guide).
   - A separate project also has its own branch allowance. `docs/costs-and-cleanup.md` says the Free plan allows 10 branches per project, and the shared project is already using several, so the dedicated project does not take branches away from it.
   - Capacity checked on 10 Dec 2026: the learner's Neon console shows about 96 projects still available, so the dedicated project fits comfortably. Neon's plan limits change, so re-check the [Neon plans page](https://neon.com/docs/introduction/plans) if this record is reused later.
   - **Fallback if no project is left:** free a slot as `docs/costs-and-cleanup.md` describes (delete graded branches or an old project, after its step is graded). Putting a second database inside the shared project is a last resort: it works with the same router and migrations, but it loses the separate compute and the per-company restore, and this record would then have to say the enterprise tier is isolated by database only.
3. **Schema per tenant is rejected.** It costs about as much to operate as database per tenant, protects less (no policy behind it), makes migrations and the catalog heavier, and Neon advises against it. We will not build it.

**When a company moves from shared to dedicated.** Only for a reason someone can write down in the contract (book 19.7): data must stay in one country, its size would slow the others, or it needs its own backup schedule or restore point. Wanting its own sign-in is **not** one of these. Single sign-on links to the company's organization in Better Auth and works on either tier.

**What does not change between tiers.**

- The company still comes only from the verified token, never from input.
- Both tiers use the same numbered migrations and the same RLS policies. The dedicated database keeps RLS on too: it is a second lock, and it keeps tools identical across tiers.
- Tools never know the tier. Only the tenant router does.
- Hyperdrive stays on, with query caching **off**, for every config (book 19.9). Every query still passes the company as a parameter as well as relying on the policy.

**Constraints this choice creates.**

- Hyperdrive bindings are static configuration, so each dedicated company needs a new Hyperdrive config, a new binding in `wrangler.jsonc` and a deploy. That is fine for a handful of enterprise customers and is not a design for hundreds.
- The `tenants` table (org, tier, binding name) must be readable before we know which database a company is in, so it lives in the shared database under its own RLS policy.
- Migrations must be additive (expand only) when rolled out, so the Worker version running during a roll-out works against both migrated and not-yet-migrated databases. A failed migration on one dedicated database must not stop the others, and the script must print one result per database.

**What RLS does not cover**, and who covers it (book 19.10). Keys and unique rules include `org_id`; "not found" replies are identical whether a row exists for another company or nowhere; the connector role cannot bypass RLS and calls no `SECURITY DEFINER` function; logs never hold rows or SQL; and the code that chooses the company is the real boundary, so it must stay in one place (`forTenant`), fed from the verified identity only. Timing differences are accepted at this size, as the book says to name them rather than hide them.

**Open item decided later:** how per-company single sign-on behaves for someone who belongs to two companies (build step 6, optional). The invitation limit is now written down below.


### Invitations: what accepting does and does not prove

Build step 5 adds `invite_member`, `remove_member` and the page `/accept-invitation`. **This server sends no email**, and that sets a limit you should know about:

- **How it works.** An admin calls `invite_member` with an address. The tool writes an invitation row (7 days, one open invitation per address, at most 50 open per company) and returns a link containing the invitation id. The admin passes the link on by hand. The invitee opens it, signs in or creates an account, and presses Accept.
- **What the server checks before it adds the person.** The invitation exists, is pending and has not expired, and the signed-in user's email, **read from the server's own user record and never from the page or the request**, equals the invited address (compared without regard to letter case). The click is claimed first, so two clicks cannot create two memberships. The POST also needs the person's browser session, a JSON body and an `Origin` that is this server, so another site cannot make a signed-in person accept something.
- **The limit.** Without email delivery the server cannot prove that the person *owns* the address they signed up with: anyone can create an account with any text as the address. Acceptance therefore rests on two things together: the invitation id (a random secret of about 190 bits that only the admin and the invitee hold) and the address match. If the link is passed to the wrong person, and they sign up with the invited address, they join. `emailVerified` is not required, because the server has no way to set it.
- **Closing the gap later.** Send the invitation by email from the server (a mail service and a verified sender) and turn on Better Auth's `requireEmailVerification`, so the address match means the person controls the mailbox. Until then, tell admins to pass the link only to the person invited, over a channel they trust, and to use a member invitation unless an admin is really meant.
- **Every wrong attempt gets the same answer.** An unknown id, an expired or used invitation and a different address all produce the same refusal, and the page shows nothing about the company until the right person is signed in.

Removing a person (`remove_member`, by email, admins only) deletes their membership, their saved approvals and refresh tokens **for that company only**, and clears their sessions' active company. Their very next call is refused with a 403, because `/mcp` re-reads membership on every request. The company's last admin cannot be removed. The tool says the same words for "not in your company" and "no such person", so an admin cannot use it to learn who else is on the server.

---

## Part 2. Every place this server touches company data, and how each gets the tenant context

### What exists today (step 06 code, copied unchanged)

- The identity is `{ userId, orgId, role }`. `src/mcp-auth.ts` reads user and company from the verified token and re-reads the role from the `member` table on every request. A removed member gets a 403 on the next call. This already covers part of build step 3; step 7 adds the tier and the explicit tests.
- Every Neon query already goes through `forTenant` in `src/db.ts`, which opens one transaction per call and sets `app.tenant_id` with `set_config(..., true)`. Only `src/db.ts` imports `pg`, and `test/architecture.test.ts` enforces that.
- Hyperdrive caching is `disabled` (checked on the account).
- The server registers **7 tools and no resources or prompts**, and uses **no KV** yet.

### The inventory

Plan for the tenant context: one `TenantContext` `{ orgId, userId, role, tier, requestId }`, built once per request in `mcp-auth.ts` and handed to every handler through a single wrapper (the next version of `withDatabaseErrors`). Handlers receive it as an argument and never call `getIdentity` or read `authInfo` themselves.

| # | Place that touches company data | Today | Plan |
| --- | --- | --- | --- |
| 1 | **Tool `describe_schema`** (`src/tools/describe-schema.ts`, `src/sales/schema-info.ts`) | `forTenant`, and its row counts pass `org_id = $1` | Takes the context from the wrapper. The router picks the database. Add a cross-tenant test that counts come back per company. |
| 2 | **Tool `answer_business_question`** (`src/sales/questions.ts`) | `forTenant`, company as a parameter | Same. Test: the same question as two companies returns each company's own total. |
| 3 | **Tool `compare_designs`** (`src/sales/compare.ts`) | `forTenant`, one read-only snapshot | Same. |
| 4 | **Tool `list_orders`** (`src/sales/orders.ts`) | `forTenant`. **The paging cursor holds only a date and an order id**, with no company or user. RLS means a cursor from another company just pages your own rows, so nothing leaks, but it breaks book rule 18.12 #4 | Put `orgId` and `userId` in the cursor and refuse a mismatch with "start again from page one". Sealing it with an HMAC can wait for step 16. Tests: Ana's cursor with another company's token, and with another user's token. |
| 5 | **Tool `get_sales_summary`** | `forTenant` | Same as 1 to 3. |
| 6 | **Tool `create_order`** (write, not idempotent) | `forTenant({ write: true })`, company passed to the insert and enforced by `WITH CHECK` | Same. The context carries `userId` so a later audit row can name the actor. Tests: a write cannot land in another company; a demoted or removed member is refused. |
| 7 | **Tool `list_company_members`** (`src/members.ts`) | Reads the D1 `member` and `user` tables directly with `orgId` as a bound value. **D1 has no row-level security**, so the only guard is the query text. It also logs through `logFailure` with no company | Move D1 company reads behind a tenant-scoped helper that takes the context and always binds `organizationId`. Add a check in `architecture.test.ts` that only that helper touches the `member` table. Role check stays in the handler, from the context. |
| 8 | **Resources** | None registered | Nothing to change today. Rule for the future (steps 10 and later): a resource handler takes the same context, URIs never contain an `org_id`, and any list or read result that depends on the caller carries `cacheScope: "private"`. |
| 9 | **Prompts** | None registered | Same rule: no company or user ID as an argument, and no per-company text unless it is read through the context. |
| 10 | **Neon business tables** (`customers`, `categories`, `products`, `orders`, `order_items`, `staging.flat_sales`) | `org_id` in every primary and foreign key. RLS forced, `USING` and `WITH CHECK`. Connector role `stockroom_app` with `NOBYPASSRLS` | Unchanged for the shared tier. The dedicated database gets the same migrations. Tests in `test/tenancy/` try guessed order IDs, a stripped `WHERE` clause and the removed `set_config`. |
| 11 | **New: `tenants` table** (org, tier, binding name) | Not there yet | Created in the shared database with its own RLS. The router reads it once per request and caches nothing in memory. Companies with no row default to `shared`. |
| 12 | **New: tenant router** (replaces the hard-wired `env.HYPERDRIVE` in `withClient`) | `withClient` always uses `env.HYPERDRIVE` | `forTenant` asks the router for the connection string by tier. The binding name comes from the `tenants` table, checked against a fixed allow-list of bindings in code. Tools never see the tier. The `set_config` call stays on both tiers. |
| 13 | **New: company settings** (currency, fiscal year start, sales threshold) | None | A `company_settings` table with RLS (a company without a row is a loading error, not a silent default, book 19.11). Cached in **KV** under `tenantKey(ctx, "settings")` = `org:<orgId>:settings`, cleared on update. KV is not a secondary source of truth: a miss reads Neon. |
| 14 | **KV keys** | No KV | Every key is built by `tenantKey(ctx, ...parts)`, in `src/tenant.ts` (kept import-free). A test fails if KV is touched anywhere else. |
| 15 | **Durable Objects, queues, Workflows, tasks, events** (steps 11 to 15) | Not present | Not built in this step. This step ships `tenantObjectName(ctx)` and the `TenantEnvelope` type (`orgId`, `userId`, `requestId`) with unit tests, so later steps start multi-tenant. |
| 16 | **Better Auth in D1** (`user`, `session`, `member`, `organization`, `invitation`, OAuth clients, tokens, consents, `rateLimit`) | The company reaches the token through `customAccessTokenClaims`, which re-checks membership. The `/select-company` page lists only the person's own companies | Unchanged. Build step 5 adds `invite_member` and `remove_member` by writing through the Better Auth adapter inside the tenant context, with the admin check done in code. Remove or demote also deletes that person's refresh tokens and consents (book 18.14, F9). Test: a removed member's refresh fails. |
| 17 | **Token to identity** (`src/mcp-auth.ts`, `src/identity.ts`) | `ORG_CLAIM` from the token, role from the database each request | Extend it to also read the tier and to mint a `requestId`. Keep the 403 for removed members. Tests: removed member's token, demoted admin calling an admin tool, and a tool argument naming another company (already blocked by the strict input schemas; test it explicitly). |
| 18 | **Logs** (`src/log.ts`, `console.error` through `logFailure`) | The line has the kind of error but **no company, user or tool**, and there is no log line for a successful call | Add one `logCall` in `log.ts` that writes `orgId`, `userId`, the tool name, outcome and duration, never inputs, results, rows or tokens. Field names start with the company so logs filter by tenant. `architecture.test.ts` keeps `console.` in `log.ts` only. A call refused before the token is verified has no company to name and writes no company field. |
| 19 | **Rate limits** | Better Auth's own limiter (`rateLimit` in D1) applies to its endpoints, not per company | Out of scope for this step. Settings from item 13 hold a per-company limit value so step 11 (Durable Objects) and step 20 (billing) can enforce it. Written down here so the noisy-neighbour answer is not forgotten (book 18.12 rule 5). |
| 20 | **Error and "not found" replies** | Tools return clear errors | Add a test that "no such order" is word for word the same whether the order exists in another company or nowhere (book 19.10 gap 2). |
| 21 | **Scripts** (`migrate`, `seed-company`, `check-roles`, `set-connector-password`) | Use the owner string from git-ignored `.env.*` files, only for the shared branch | `migrate` gets a mode that walks every tenant database from the `tenants` table, with one result line per database. Seed and check scripts take a database name explicitly. Owner strings stay out of the Worker. |
| 22 | **Tests** | Docker Postgres for RLS; `matrix.test.ts` etc. | New `test/tenancy/` with two companies, one shared and one dedicated (a second Docker database in the test setup): guessed order IDs, resource URIs (none yet), KV keys, a tool with its `WHERE` removed, switching to a company you don't belong to, and access after removal. Every attempt must fail. |

### Order of work for the next prompts

1. **Build step 3 (done).** `Identity` is now the tenant context `{ userId, orgId, role, tier, requestId }`, built once per request in `src/mcp-auth.ts` (the tier is `"shared"` until step 4 adds the `tenants` table; `tierOf` is the one place that will read it). `tenantKey`, `tenantObjectName`, `TenantEnvelope` and `tenantEnvelope` are in `src/tenant.ts` (pure, import-free) with unit tests in `test/tenant.test.ts`. The `list_orders` cursor now records company and person and is refused for anyone else. `listMembers` takes the tenant context, and `test/architecture.test.ts` keeps D1 reads in `src/auth.ts` and `src/members.ts` and tenant names in `src/tenant.ts`. `test/tenancy-context.test.ts` proves that an argument naming another company is refused or ignored by every tool. **Not done yet:** the per-call log line (row 18 above, `logCall`), which moves to step 17 (testing and observability) where OpenTelemetry logs and traces are built, so it is written once there.
2. **Build step 4 (done; moving a real company waits for the first deploy).** Migration `0009_tenants.sql` adds the `tenants` table (read-only for the connector, forced RLS). `src/tenant-router.ts` picks the Hyperdrive binding named in the tenant context, and `src/db.ts` (`forTenant`, `lookupTenant`) is the only caller, so no tool knows its tier (an architecture test fails the build if one does). A company with no row is shared; a lookup failure fails closed with the usual "temporarily unavailable" tool error, never a fallback to shared. `npm run db:migrate:all` applies the migrations to the shared database and every dedicated binding in `wrangler.jsonc`, one result each; `npm run tenant:set` moves a company. Done on Neon and Cloudflare: migration 0009 applied to the `step-07` branch, connector role password set, Hyperdrive config `learn-mcp-step-07` created (caching off). The dedicated Neon project `learn-mcp-step-07-enterprise` also exists now: the same nine migrations are applied, its connector role passed the safety checks, and Hyperdrive config `learn-mcp-step-07-enterprise` (caching off) is bound as `HYPERDRIVE_ENTERPRISE`. Still to do after the first deploy: sign in once so companies exist in the new D1 database, pick the enterprise company, seed its data with `npm run db:seed:enterprise -- <company id>` and move it with `npm run tenant:set -- <company id> dedicated HYPERDRIVE_ENTERPRISE`.
3. **Build step 5 (done).** `list_my_companies` (read-only; says to reconnect, because no tool switches companies), `get_company_settings` and admin-only `update_company_settings` (currency, fiscal year start month, sales threshold). Settings are in Neon (`company_settings`, forced RLS, no DELETE right, same migration on both tiers) and cached in Workers KV under `tenantKey(ctx, "settings")` for 5 minutes, cleared on update; the cache can only speed reads up, never decide them. `invite_member` and `remove_member` are admin-only and write through Better Auth's adapter inside the tenant context, checking the role themselves; members get a clear `Forbidden (403)`. Invitations are accepted on `/accept-invitation` (see the limit above). KV namespace `learn-mcp-step-07-settings` was created and bound as `SETTINGS_KV`; migration 0010 is applied to both Neon databases.
4. **Build step 6 (optional).** Per-company single sign-on.
5. **Build step 7 (done).** The cross-tenant suite, `test/tenancy/`, and its results are in Part 3.

### Hand-offs I still need from you

- The Neon branch `step-07` and its owner string in `.env.step-07` (already waiting from the setup).
- For the dedicated tier: a second Neon project for the enterprise test company and its owner string, in a new git-ignored `.env.*` file. I will not create Neon projects or Hyperdrive configs without telling you first.

---

## Part 3. Results of the cross-tenant suite (build step 7)

Run on 10 December 2026 with `npm test`: **33 test files, 683 tests, all passing**. The suite itself is `test/tenancy/` (4 files, 104 tests, plus `world.ts` that builds the two companies); `test/tenancy-context.test.ts` (9 tests, from build step 3) proves that a tool argument naming another company is ignored or refused.

**The two companies.** A is on the **shared** tier (its rows are in the shared tables). B is on the **dedicated** tier (its rows are in its own database behind `HYPERDRIVE_ENTERPRISE`, routed there by a row in the shared `tenants` table). Each has an admin and a member. B has private rows that exist only in B (eight "Bravo Secret" customers, products and orders, ids and order numbers A does not have), so a leak has something recognisable to show and a guess at an id means something. Two more companies sit in the same databases and nobody signs in as them: one beside A and one beside B, so row-level security has other companies' rows to hide.

**The rule of the suite: every attempt must fail.** "Fail" means refused (an error, or a 403 before any tool runs), or answered for the caller's own company only. A test also proves each attack is real: the data it goes after exists, and the same call works for the right company.

| Attempt, by company A (or A's people) | Where | Result |
| --- | --- | --- |
| Call **every tool** (12) with B's names, ids, emails and a company id in the arguments, then read each whole answer for anything of B's | `tools.test.ts` | Every answer was A's own or a refusal; nothing of B's in any of them. A guard fails the suite if a tool is added without an attack |
| Smuggle B in a header (`X-Tenant`, `X-Org-Id`, `X-Database`, `X-User-Id`) or the query string | `tools.test.ts` | Ignored: the answer is A's |
| **Guess B's order numbers** (90001 to 90008) in `list_orders` cursors, with B's company, with A's company, and with a colleague's cursor | `ids-and-uris.test.ts` | Refused, or moves only through A's own orders |
| **Guess B's customer and product ids** in `create_order` (ids only B has) | `ids-and-uris.test.ts`, `tools.test.ts` | Refused in the same words as an id that exists nowhere; nothing written to either database |
| **Resources and prompts**: list, read and get with 9 guessed URIs (note, order, settings, ui, file, https, postgres), prompt names, subscribe and completion, both kinds of client | `ids-and-uris.test.ts` | Nothing is offered, and every read is refused with nothing of B's. **This server registers no resources and no prompts**; the test fails the moment one appears, so it cannot go uncovered |
| **KV keys**: read B's cached settings by reading while they are cached, plant entries under B's key, change A's settings, list keys, build keys with the separator in a part or in the company id | `kv-and-database.test.ts` | A never sees B's entry; A's update clears only A's key; every key in KV starts with its own company; keys that try to cross are refused when built |
| **A query with its WHERE clause removed**, in the shared and the dedicated database, on 8 tables each: `SELECT *`, `OR TRUE`, `<> me`, a join, a named neighbour; also with no company set, and INSERT, UPDATE and DELETE on a neighbour's rows | `kv-and-database.test.ts` | Row-level security returned only the caller's own rows; 0 rows with no company; the write was refused or changed 0 rows; the neighbour's rows were unchanged |
| **Sent to the wrong database** (A through B's database, B through the shared one) | `kv-and-database.test.ts` | 0 rows on every business table. No company's rows exist in the other tier's database |
| **Move itself to another tier** (UPDATE, DELETE, INSERT on `tenants`), read B's `tenants` row | `kv-and-database.test.ts` | `permission denied`; A sees no row of B's though it is in the same table |
| **Company set for one transaction only**, checked on one connection reused twice | `kv-and-database.test.ts` | The second transaction starts with no company, in both databases |
| **Switch to a company the user does not belong to**: a token naming B for A's admin, for A's member, and for a company that does not exist, on `tools/list` and on every tool | `switching-and-removal.test.ts` | 403 on every call. The sign-in server also refused to make B the active company of A's session. No tool switches company, and none takes one as input |
| **Access after removal**, in each tier: a member removed by the tool, a member removed straight in the database, a removed admin, a demoted admin, and an invitee removed after accepting | `switching-and-removal.test.ts` | The very next call is a 403 on `tools/list` and every tool, or `Forbidden (403)` for a demoted admin; a used invitation link cannot bring them back; they still work in their own company |
| **Removal in one company** leaving the other alone | `switching-and-removal.test.ts` | B's people and data are exactly as they were |

**Proof that the suite can fail.** I planted five bugs one at a time in the server's code and ran `test/tenancy/`. Each was caught, then removed:

| Planted bug | Caught by |
| --- | --- |
| Membership no longer checked when the identity is built | 10 tests (switching and removal) |
| The router ignores the dedicated binding and always uses the shared database | 7 tests (routing, tools, wrong-database) |
| The settings cache key is the same for every company | 4 tests (KV, settings) |
| Removing a person forgets to delete the membership | 6 tests (removal) |
| The company is set for the whole connection instead of the transaction | 2 tests (the one-connection test; the first run of this planted bug passed the other 111, which is why that test was added) |

**What this suite does not prove.**

- It runs against a Postgres in Docker, never Neon, so Hyperdrive's real connection pooling and caching are not exercised. Caching is switched off in both configs (checked with `wrangler hyperdrive get`), and `set_config(..., true)` is proved on one reused connection instead.
- KV is eventually consistent across locations: after an update another location can serve the old copy for up to about a minute. The cache is a speed-up with a 5-minute expiry, not a source of truth.
- Timing differences (how long a query takes) are accepted at this size, as the book says to name rather than hide.
- The OAuth refresh path (a removed person asking for a new token) is covered by deleting their refresh tokens and approvals (`test/company-admin.test.ts`) and by the 403 on `/mcp`, not by driving a full refresh through Better Auth.
- Invitations rest on the invitation id plus an address match, because the server sends no email (see "Invitations" above).
