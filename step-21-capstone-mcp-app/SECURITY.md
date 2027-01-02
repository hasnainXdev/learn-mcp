# Security: threat model and controls

This is the threat model for Stockroom Inventory. Each risk has a deterministic control in code and a test that proves it where the proof can run locally. Live client checks are recorded in `NOTES.md`.

| Risk | Control | Proof |
| --- | --- | --- |
| A stolen or expired token calls `/mcp` | `requireMcpAuth` verifies signature, issuer, audience (this server's `BETTER_AUTH_URL` resource), and expiry; answers 401 with `WWW-Authenticate` | `src/mcp-auth.ts`, `test/inventory.test.ts` (all calls use properly issued tokens) |
| A removed or demoted member keeps their old role | `resolveIdentity` re-reads the D1 `member` row on every request and returns 403 when membership is gone; `roleOf` maps stored role to `manager` or `staff` | `src/mcp-auth.ts`, `test/inventory.test.ts` (staff refused `update_company_settings`) |
| One company reads or writes another company's rows | Forced RLS `USING`/`WITH CHECK (org_id = current_setting('app.tenant_id', true))` on all business tables; `stockroom_app` has `NOBYPASSRLS` and no `BYPASSRLS`; company set per transaction with `is_local = true` | `db/migrations/0001_connector_role.sql`, `0005_rls_policies.sql`, `test/inventory.test.ts` (cross-tenant read returns only own rows; unscoped read returns zero) |
| A tool takes a company or user id from the model | No tool input schema contains an org, tenant, company or user id; identity comes only from the verified token | `scripts/check-architecture.sh` R7, `src/identity.ts` |
| A staff member calls a manager-only tool | `secureTools` wraps every `McpServer.registerTool` call; `TOOL_SCOPES` and `scopesOf` fail closed; denied calls are audited | `src/security/guard.ts`, `src/security/scopes.ts`, `test/inventory.test.ts` |
| A destructive action runs without a person's approval | `requireConfirmation` mints an HMAC-sealed `requestState` or `confirmation_token` bound to company, user, tool and argument digest, with a 5-minute TTL; the two-call fallback exists for clients without elicitation | `src/security/confirm.ts`, `test/inventory.test.ts` (`approve_purchase_order` returns `confirmation_required` first) |
| Confirmation replay or forgery | Seal key `CONFIRMATION_KEY` is at least 32 chars; payload binds `orgId`, `userId`, method and canonical argument digest; a missing or short key fails closed | `src/security/confirm.ts` |
| Supplier or purchase-order notes contain injected instructions | `UNTRUSTED_OUTPUT_TOOLS` marks results with a security note and `_meta["stockroom/untrusted-text"] = true`; widgets render text with React escaping and no `innerHTML`; write arguments never come from stored text | `src/security/untrusted.ts`, `scripts/check-architecture.sh` R13, `test/inventory.test.ts` (injection string stays literal text in supplier and PO notes) |
| A leaked connector string lets someone drop tables or bypass RLS | Connector role owns nothing, has only `SELECT, INSERT, UPDATE, DELETE` on business tables, no `TRUNCATE`, `REFERENCES` or `TRIGGER`, and cannot create objects in `public` | `db/migrations/0001_connector_role.sql`, `0006_grants.sql` |
| Tokens or secrets are forwarded to a tool, log or widget | `toAuthInfo` sets `token: ""`; `BETTER_AUTH_SECRET` read only in `src/auth.ts`, `CONFIRMATION_KEY` only in `src/security/confirm.ts`; only `src/log.ts` writes structured logs | `scripts/check-architecture.sh` R8, R9, R10, R11 |
| Company settings leak through a shared cache | Keys are `org:<orgId>:settings` via `tenantKey`; only `src/settings.ts` touches `SETTINGS_KV`; Neon remains the source of truth | `src/tenant.ts`, `src/settings.ts`, `scripts/check-architecture.sh` R5, R6 |

**Out of scope for this capstone.** Company SSO, enterprise dedicated database, pgvector document search, Durable Objects, Queues, Workflows, Tasks, Events, and Stripe billing are deliberately omitted; see `NOTES.md` for the one-line reason each.

**Live checks still owed.** Confirm the token's `audience` claim in the deployed Worker's discovery document, replay a confirmation token after expiry or with a different user, and run the injection prompts in Claude and ChatGPT. Record the results in `NOTES.md`.
