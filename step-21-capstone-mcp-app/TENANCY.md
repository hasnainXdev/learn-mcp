# Tenancy: how two companies stay apart

Stockroom Inventory uses one Worker, one sign-in D1 database, one settings KV namespace, one Hyperdrive configuration and one Neon database with shared business tables. Every company's rows are separated by forced row-level security.

## The verified company

1. `requireMcpAuth` verifies the bearer token (signature, issuer, audience, expiry).
2. `resolveIdentity` reads `sub` and `org` from the verified claims, then re-checks the `member` row in D1 on **every request**; a removed or demoted person is refused immediately.
3. The resulting `{ userId, orgId, role, requestId }` travels in `authInfo.extra`. No tool, resource, prompt or skill takes a company or user id as input.

## The database boundary

- Every business table carries `org_id` and has `ENABLE ROW LEVEL SECURITY` plus `FORCE ROW LEVEL SECURITY` (`db/migrations/0005_rls_policies.sql`).
- One policy per table: `USING (org_id = current_setting('app.tenant_id', true))` and `WITH CHECK (...)`.
- `src/db.ts` sets the company with `SET_TENANT_SQL` (`SELECT set_config('app.tenant_id', $1::text, true)`) inside a transaction; `is_local = true` forgets the setting on commit/rollback so a pooled Hyperdrive connection cannot carry it to the next request.
- If no company is set, `current_setting` is NULL, `org_id = NULL` is never true, and queries see nothing (fail closed).
- The Worker logs in as `stockroom_app` (`NOBYPASSRLS`, no ownership, no `TRUNCATE`, `REFERENCES`, `TRIGGER` or `CREATE`).

## Keys, skills and cache

- `SETTINGS_KV` keys start with `org:<orgId>:` and are built only by `tenantKey` in `src/tenant.ts`; only `src/settings.ts` touches the cache.
- Per-company playbooks are read with `forTenant` and returned only to the signed-in company.
- Audit rows carry `org_id`, `user_id`, `tool`, `outcome`, `request_id` and `created_at` under the same forced RLS.

## Proof

`test/inventory.test.ts` seeds two separate companies (`org_rls_a_*` and `org_rls_b_*`) into the same migrated Postgres database, then uses the Worker's connector login (`stockroom_app`) to prove:

- with `app.tenant_id = A`, only A's products are visible;
- B's products never appear in A's result;
- with no tenant set, zero rows are visible.

`scripts/check-architecture.sh` enforces the boundaries in `ARCHITECTURE.md`; CI runs both.

**Enterprise tier:** not chosen. Stockroom's two sample companies fit the shared-table RLS model, and a dedicated Neon database would add per-tenant connection management without a customer requirement.
