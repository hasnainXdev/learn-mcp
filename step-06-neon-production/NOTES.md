# Step 06 notes

**Live `/mcp` URL:** https://learn-mcp-step-06.mcp-apps.workers.dev/mcp

## Two roles, two jobs

| Role | Who uses it | What it can do |
| --- | --- | --- |
| **Owner** (`neondb_owner`) | The migration, seed and check scripts, from your computer only | Everything: it owns the tables. On Neon it also has `BYPASSRLS`, so row-level security never filters it |
| **Connector** (`stockroom_app`) | The Worker, through Hyperdrive | Read and write `customers`, `categories`, `products`, `orders`, `order_items`; read `staging.flat_sales`. Nothing else: no `DROP`, `ALTER`, `TRUNCATE`, new tables or roles, and it owns nothing |

The connector is created by a **SQL migration** (`db/migrations/0007_connector_role.sql`), not in the Neon console. A role made in the console or API joins `neon_superuser`, which has `BYPASSRLS`, and a role with `BYPASSRLS` skips every row-level security policy. The migration has no password in it (it is committed to a public repo); `npm run db:connector:step` sets a random one and saves the connection string in `.env.connector-step-06`, which Git ignores.

How I know the role is safe, three ways:

- `test/roles.test.ts` reads `rolbypassrls` for `stockroom_app` and fails if it is true. It also lists every right the role holds on every table from Postgres's catalog (so a later table with a wide grant, or a `TRUNCATE` right, fails), and tries the forbidden statements one by one. A throwaway role built the unsafe way proves the check can fail.
- The migration itself stops if a role called `stockroom_app` already exists with `BYPASSRLS`, `SUPERUSER`, `CREATEROLE`, `CREATEDB` or `REPLICATION`.
- `npm run db:check:step` runs the same check against the real Neon branch. On `step-06` it printed `bypassRls: false`.

## What pooling changes

Postgres is expensive to connect to: a TCP connection, TLS, a login, and a server process on the Neon side. A Worker is the worst client for that, because it lives for one request and keeps nothing between requests. A connection per request would repeat that work every time and could run Neon out of connections under load.

Hyperdrive sits between the Worker and Neon and keeps a pool of connections already open. The Worker's `pg` Client connects to Hyperdrive (cheap, close by) and Hyperdrive lends it a real connection **for the length of a transaction**, then takes it back. So:

- **The code barely changes:** `src/db.ts` still opens a Client per call and closes it. Only the address changed: `env.HYPERDRIVE.connectionString` instead of a Neon string. The Worker no longer holds any database password.
- **The connection is only yours for one transaction.** The next query may run on a different connection, and another company's request may use the one you just had. A plain `SET` (a timeout, a setting) does not survive. Anything a query depends on must be set **inside the transaction that uses it**, with `SET LOCAL` or `set_config(..., true)`. This is why each tool call is exactly one transaction, and it is how the company is set in the row-level security prompt.
- **Hyperdrive wants Neon's direct address,** not the `-pooler` one. Hyperdrive is the pooler, and Neon's pooler in front of it would be a second one on top. Step 05 used the pooled address because it had no Hyperdrive. The scripts also use the direct address (a migration needs one continuous session and a lock).
- **Locally there is no pooling.** `npm run dev` gives the binding a `localConnectionString`, so the Worker connects straight to the dev branch. That is fine for development, but it means pooling and caching are only really exercised after you deploy.

## Why Hyperdrive's query caching is off

Hyperdrive can cache the result of a read query and answer the next identical query without asking Neon. For a public news page that is a big win. For a server with many companies it is dangerous, for one reason: **the cache decides what is "the same query" from the SQL text and its parameters, and the company is not in either.**

Here the company is a database setting (`app.tenant_id`, row-level security reads it, book lesson 19.9), set in the same transaction before the query. The query then reads something like `SELECT * FROM orders ORDER BY order_date DESC LIMIT 20`. Company A runs it and Hyperdrive stores the rows Postgres returned for A. Company B runs the same text a moment later. The cache cannot see that a different company is set, so it can answer B with A's rows, and Postgres, where row-level security would have filtered them, is never asked. Row-level security protects the rows only if every query actually reaches the database.

So the cache is turned off for this database: `--caching-disabled` when the Hyperdrive config is created. Pooling and the fast connection setup stay. The same applies to the stale-reads problem: a company that just created an order must see it immediately.

## Row-level security: the database enforces the company

Until migration 0008 every query added `WHERE org_id = $1` by hand, so one forgotten filter in one future query would show a company another company's rows. A **policy** makes Postgres add the filter to every query itself, whatever the code says. The code keeps its own filters too: two guards, one behind the other.

```sql
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON orders
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
```

- **`USING`** decides which rows a query may *see, update or delete*. **`WITH CHECK`** decides which rows it may *write* (an insert, or the new value of an update). Both are written out on purpose: a policy with no `WITH CHECK` reuses `USING` and is safe, but one written `WITH CHECK (true)` lets a company write rows for another and nothing in `USING` would show it.
- **Fails closed.** `current_setting('app.tenant_id', true)` is `NULL` when no company is set, `org_id = NULL` is never true, so a query with no company sees nothing and may write nothing. On the real dev branch the connector sees 0 orders with no company, 120 with `demo-stockroom` set, and 0 for any other company.
- **For all roles, and FORCEd.** There is no `TO stockroom_app`: `FORCE` applies the policy to the table's owner too, and a policy for the connector alone would hide every row from the owner's own seed and migration scripts. So `scripts/seed-lib.ts` now sets the company exactly as the Worker does: first the demo company to *read* the source rows, then the new company to *write* the copies (one statement can only see one company, so the demo rows are read into memory first).
- **Two roles skip every policy by design of Postgres:** a superuser and any role with `BYPASSRLS`. That is why the connector is `NOBYPASSRLS` (migration 0007), and a test reads `rolbypassrls`. **On Neon the owner, `neondb_owner`, does have `BYPASSRLS`** (checked on the dev branch: it sees all 360 orders with no company set). So on Neon, row-level security protects against the *connector*, the login the Worker holds, which is the one that could leak. `FORCE` matters for an owner that does not bypass; the tests make one (`stockroom_owner`) so it is really exercised, which is stricter than production.

## `forTenant`: the one door to business data

`forTenant(ctx, fn, { write? })` in `src/db.ts` is the only code that opens a transaction or sets the company. It reads the company from the **verified identity** in `ctx` (never an argument), opens the transaction (read-only `REPEATABLE READ` unless `write: true`), calls `set_config('app.tenant_id', $1, true)` with the company as a **bound parameter**, sets the statement timeout, runs the tool's queries, and commits (or rolls back if anything throws). All six tools use it.

The third argument, `true`, makes the setting last until the end of the transaction. Behind Hyperdrive that is what makes it safe: the connection goes back to the pool with the company already forgotten. A setting made with `false` would stay on the connection for whoever borrows it next (book lesson 19.9); the matrix plants exactly that bug (below). `test/architecture.test.ts` fails the build if a tool imports the driver, `withClient`, or opens a transaction of its own, or if anything but `src/tenant.ts` names the setting.

## The gaps row-level security leaves (book lesson 19.10)

| Gap | What closes it | Where it is checked |
| --- | --- | --- |
| A "not found" that tells you the row belongs to someone else | Queries only look inside the caller's company, so a missing row and another company's row are the same empty result and the same words. | `create-order.test.ts` and the tool matrix compare the error for another company's customer or product with one that exists nowhere, by id and by name |
| A `SECURITY DEFINER` function | None exist. It runs with its owner's rights, which the policy does not limit. | `security-gaps.test.ts` plants one: a company with no rows counts the demo company's 120 orders through it. `scripts/security-checks.ts` finds it |
| A view that is not `security_invoker`, or a materialized view | None exist. A plain view reads as its owner; a materialized view is a stored copy with no policy at all. | Both planted: both leak 120 rows to a stranger. A `security_invoker` view is let through, a view the connector cannot read is not a way in |
| `TRUNCATE` | Row-level security does not apply to it. The connector never had it; migration 0008 takes it from the **owner** and `PUBLIC` too (and from `neon_superuser`, whose members, including the owner, would otherwise inherit it), on every table now and every table created later. | `rls.test.ts` tries to truncate all 10 tables as each role; `security-gaps.test.ts` shows a company with no rows emptying everyone's table once it has the right |
| Rows in logs and errors | `src/log.ts` logs only the kind of failure (code, constraint and table names), never `detail` (which holds the failing row), values or the address. Nothing calls `console` except that file. | `db.test.ts` forces a check violation and a duplicate key and shows the row marker is in the driver's error but in neither the log nor the reply; `architecture.test.ts` forbids `console` elsewhere |

`npm run db:check` and `npm run db:check:step` run the same catalog checks against a real Neon branch. On the dev branch both print OK.

## The data matrix (book lesson 19.12) and the bugs planted in it

`test/matrix-support.ts` acts as one company against **every table** (read its own rows and only those; write its own row; try to write, change, delete or hand over a row of the other company, which must be refused *by row-level security* and not by some other error) and, in `test/matrix.test.ts`, against **every tool** through `/mcp`, with the other company's data marked (every customer, product and category name starts with `B-`, plus doubled quantities and extra customers) so a leak could not hide. The matrix has a positive control (a company must see its *own* rows) so "sees nothing" cannot pass for "is protected". The same matrix runs on the real code, which must come back clean, and on code with a bug planted in it.

Planted, on a scratch copy of the database or as a buggy route:

1. **A policy whose `WITH CHECK` is `true`**, on `orders`. Reads still look perfect. The matrix reports `plant-a wrote a row for plant-b into orders` (and the reverse), and only for that table. Removed, the matrix is clean again.
2. **A query outside `forTenant`**. With no company set it cannot even see its own rows (the positive control fails, on every table). The dangerous variant, a pooled connection that an earlier request set with `set_config(..., false)`, leaks: `A can read 120 row(s) of B in orders`.
3. **A tool query with no `org_id` in its `WHERE` clause**. The matrix **cannot** catch this: row-level security still hides the other company's rows, so every route returns exactly the caller's own data and the matrix reports nothing. I also planted it in the real `list_orders` query: the matrix over the real tools and `orders-tools.test.ts` stayed green, and only the two query checks failed.

## Which check catches which bug

| Bug | Table matrix | Tool matrix (`/mcp`) | Catalog check (`security-checks.ts`) | Query check: run as a role that bypasses RLS | Query check: search the source | Architecture test |
| --- | --- | --- | --- | --- | --- | --- |
| Policy with `WITH CHECK (true)` | **catches** | misses (no tool writes another company's row) | **catches** | misses | misses | misses |
| Policy `USING (true)`, RLS off, or not forced | **catches** (tested on each) | misses (the tools' own `org_id` filters still cover it) | **catches** (tested on each) | misses | misses | misses |
| Query outside `forTenant` | **catches** (own rows missing) | **catches** (planted in the real `list_orders`) | misses | misses | misses | **catches** (planted: two rules fail) |
| Company left on a pooled connection (`set_config(..., false)`) | **catches** (reads the other company) | not tried | misses | misses | misses | by rule: only `tenant.ts` may name the setting |
| **Query with no `org_id` filter** | **misses** | **misses** (planted in the real `list_orders`: still green) | misses | **catches** | **catches** | misses |
| `SECURITY DEFINER` function, plain or materialized view, `TRUNCATE` right | misses (it only tries tables) | misses | **catches** (each planted) | misses | misses | misses |
| A row in a log line | misses | misses | misses | misses | misses | by rule: nothing but `log.ts` logs; `db.test.ts` checks what `log.ts` writes |

"Catches" means a test fails when the bug is there; each was planted to see it. "By rule" means a test enforces a rule that forbids the bug, but I did not plant that exact bug.

The one that matters most is the **missing `org_id` filter**, because row-level security makes it invisible to any test that only looks at results. Two checks of the queries themselves catch it, and they work differently on purpose:

- **Run every query without the database's help.** `matrix.test.ts` runs all 28 read queries (the ten questions in both designs, `list_orders`, the three summaries, the schema description, the anomaly scan) once through `forTenant` and once on a connection that bypasses row-level security. The answers must match. They only do if each query filters by company itself, because the second run has no policy to lean on. `create_order` is checked the same way: asked for another company's customer on a bypassing connection it must still say "not found".
- **Search the source.** `scripts/query-lint.ts` finds every SQL string that touches a business table and fails if it has no `org_id = $1` (or is not an `INSERT` that writes the company first). It is a heuristic, not a SQL parser: SQL built from pieces at run time could slip past it, which is why the first check exists too. Its own tests show what it flags and what it lets through.

## Where the connection strings live

Every file is matched by `.env.*` in `.gitignore`, and none is ever printed or pasted into chat.

| File | Holds | Used by |
| --- | --- | --- |
| `.dev.vars` | `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL` | `wrangler dev` (it hands the **whole** file to the Worker, so no database string is in it) |
| `.env.dev` | owner string of the **dev** branch | `npm run db:migrate`, `db:seed`, `db:check`, `db:connector` |
| `.env.step-06` | owner string of the **step-06** (production) branch | `npm run db:migrate:step`, `db:seed:step`, `db:check:step`, `db:connector:step` |
| `.env.connector-dev` | connector string of the dev branch | `npm run dev` |
| `.env.connector-step-06` | connector string of the step-06 branch | `wrangler hyperdrive create` |

## Decisions to check (a reviewer's list)

- **`compatibility_date` is `2026-12-06`, not the creation day.** The installed local runtime (workerd 1.20261129.1) refuses a later date, so every test file failed to start with `2026-12-08`.
- **The connector has no right to `staging.sales_1nf`, `orders_2nf` or `order_lines_2nf`.** They hold the sample data from before there were companies (no `org_id`), so no company's sign-in may read them.
- **Tests build their own Postgres roles.** The test database's admin is a superuser and would skip any policy, so the Worker's code is tested as `stockroom_app`, and setup work (seeding, checking what a migration built) is done as the owner through `asOwner` in `test/db-helpers.ts`.
- **Migration 0008 is applied to the dev branch only so far.** The `step-06` (production) branch gets it with the deploy, in the next prompt, so production is migrated and deployed together.
- **The connector may only *read* `staging.flat_sales`** (migration 0007), so a write there is refused for the missing right before any policy is asked. The policies on that table are therefore tested through the owner role (`ownerRoutes` in the matrix), which FORCE also binds.
- **The test owner is stricter than Neon's.** `neondb_owner` has `BYPASSRLS`; `stockroom_owner` in the tests does not, so that `FORCE` and the seed script's company setting are really exercised.
- **`describe_schema` and the other tools still pass `org_id` to their queries.** Row-level security is a second guard behind them, not a replacement, and the third planted bug shows why the first guard still needs checking.
- **Hook timeout is 60 seconds.** Dropping a database makes Postgres checkpoint, which is slow after a file that makes many scratch copies to plant bugs in.
- **Re-running `npm run db:connector:step` is refused** while `.env.connector-step-06` exists, because a new password would lock out the Hyperdrive config still using the old one.

## Reflection

Write three lines in your own words: 
what you learned i learned how neon production hyperdrive db works what is the purpose of it.
what was hard and how you got past it nothing was haed actually seeing the previous step i pretty much did the same thing, in this step i just added hyperdrive some more tests for it and many other features.
and what you will learn next on your own i will learn how can make proper multi-tenancy system
