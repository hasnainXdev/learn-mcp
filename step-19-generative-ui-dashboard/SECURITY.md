# Security: threat model, fixes and proof

This is the threat model of the Stockroom MCP server (step 16). It lists what is protected, who might attack it, the ways in, and for each risk the fix and the test that proves it. It was written for Stockroom's retail clients' security questionnaires, so each line says what the server does, not what it hopes.

Tests are named by file and by the title of the test. Run them all with `npm test`. The test files are `test/hardening.test.ts` (new in this step), `test/architecture.test.ts` (rules about the shape of the code), and the older suites each risk points at.

## 1. What is protected (assets)

| Asset | Why it matters | Where it lives |
| --- | --- | --- |
| A company's business data (customers, orders, products, policies, playbook, settings, reports, events) | It is the client's business. One company seeing another's is a breach | Neon, under forced row-level security; dedicated Neon database for enterprise companies |
| Who may do what (company, role) | Everything else depends on it | Better Auth tables in D1; read again on every request |
| The signing secrets: `BETTER_AUTH_SECRET` (sessions, tokens, the key for webhook secrets) and `CONFIRMATION_KEY` (seals confirmations) | Anyone with one can forge what it protects | Wrangler secrets; never in code, logs or results |
| Access tokens and webhook signing secrets | Replaying one acts as the person | Tokens: only the client holds them (the server's tool context has none). Webhook secrets: AES-GCM encrypted in Neon |
| The audit log | The record of who did what | Neon, append only |
| Cost (Workers AI, Neon, Workflows) | An attacker can run up the bill | Rate limits, size limits |

## 2. Who might attack it (attackers)

1. **A person outside any company** with the server's address: no token, a forged token, a stolen token meant for another service.
2. **A member of company A** who tries to reach company B (guessed ids, injected company names), or to do what only an admin may.
3. **An admin of a company that has been turned against it:** a removed or demoted person whose background work is still running.
4. **Someone who can write text the model will read** without being a user of the server: a customer or product name in a CSV or web form, a display name at sign-up, a policy passage. They never call the server; they try to make the **model** call it for them (prompt injection).
5. **A client or a model that is honest but wrong**: it retries a destructive call, sends an oversized input, loops on a read.
6. **Someone who gets the code or a log**: a fork on GitHub, a log export.

## 3. Entry points

`POST /mcp` (every tool, resource, prompt and the Tasks and Events methods), the OAuth and sign-in pages (`/api/auth/*`, `/sign-in`, `/consent`, `/accept-invitation`), the discovery documents under `/.well-known/`, the queue consumers (messages from this Worker only), webhook deliveries (outbound), and the Workflow runs.

## 4. Top risks, ranked, with the fix and the proof

Ranked by how bad it is if it happens and how likely it is. The first six are the ones a security questionnaire asks about.

| # | Risk | Fix | Proof |
| --- | --- | --- | --- |
| 1 | **One company reads or changes another's data** (guessed ids, injected company names, a shared cache) | The company comes only from the verified token, never from input. Every query runs through one helper that sets the company for the transaction; row-level security (forced, with `USING` and `WITH CHECK`) is the second lock; KV keys, Durable Object names and queue messages start with the company; results that depend on the caller are `private` | `test/tenancy/*.test.ts` (company A attacks company B through every tool, including `list_audit_log`), `test/rls.test.ts`, `test/tenancy/ids-and-uris.test.ts`, `test/tenancy/kv-and-database.test.ts` |
| 2 | **A token for another server (or no server) is accepted**: replay of a token issued for the billing service, a forged or unsigned token, an expired one | Every `/mcp` request is verified for signature, issuer, **audience (this server only)** and expiry before any code runs, by `requireMcpAuth` (`src/mcp-auth.ts`). A missing company claim or a person who is no longer a member is a 403 | `test/security.test.ts` ("rejects a token made for a different server", "...signed with someone else's key", "...claims to need no signature", "...from another issuer"), `test/mcp-auth.test.ts` |
| 3 | **Token passthrough**: the user's token is sent on to another service | The tool context carries **no token** (`token: ""` in `toAuthInfo`). Nothing the server calls takes a user's token: the AI binding, queues, Workflows and signed webhooks use the server's own credentials | `test/architecture.test.ts` ("no code forwards a user's token...") |
| 4 | **Prompt injection through data**: a customer name, product name, display name or CSV row that tells the model to call a tool | Three layers. (a) Results that can carry people's text are **marked as data** with a note and `_meta["stockroom/untrusted-text"]`. (b) Nothing in data can start an action: write tools take arguments only from the model's call. (c) The tools that cannot be undone **need a person's confirmation** (risk 5), so a fooled model still cannot get past the person. Widgets render text as text | `test/hardening.test.ts` ("text from data is data": a customer named with an injected instruction, a display name, and a CSV row, none of which causes a write; the results are marked), `test/architecture.test.ts` ("no screen puts text into the page as HTML") |
| 5 | **A destructive or irreversible action runs without the person's approval** (`remove_member`, `approve_report` which publishes, `bulk_import_orders` which adds orders this server cannot remove) | The first call **does nothing**. A client that declared elicitation gets `input_required` with a form that says exactly what will happen and asks the person to type a word (the address, `PUBLISH`, the row count). Any other client gets the **two-call route**: a summary and a sealed `confirmation_token`, which the same call must send back. The state is sealed with an HMAC (`CONFIRMATION_KEY`, the SDK's `createRequestStateCodec`), expires in 5 minutes, and is bound to **the company and person who asked** (what the codec binds) and to **the tool and a digest of the arguments** (sealed into the payload and compared again, because the codec binds only what we give it). One confirmation starts one import. No form ever asks for a password, token or payment detail | `test/hardening.test.ts` ("confirmations (the two-call route...)" and "confirmations (a client that can show a form)"): does nothing on the first call; changed arguments, a tampered or cut token, an expired token, another admin of the same company, **a user from another company**, a token for another tool, a forged or expired `requestState` are all refused and change nothing; one confirmation starts one import |
| 6 | **A member does what only an admin may**, or a demoted admin keeps their power | Two independent guards per rule. The gate in `src/security/guard.ts` derives **scopes from the caller's current role** (`stockroom:read`, `:write`, `:admin`) and refuses a tool whose scope is missing; the tool's own role check is the second. A tool with no scope entry is refused. The role is read from the database on every request, so a demotion or removal takes effect on the next call | `test/hardening.test.ts` ("scopes per tool": every tool has a scope; a member is refused on every admin tool; a demotion takes the admin scope away on the next call), `test/mcp-auth.test.ts`, `test/tenancy/switching-and-removal.test.ts` |
| 7 | **Background work runs with stale authority** (a person is removed or demoted after starting an import, a report or a webhook subscription) | Every queue message, Workflow run, task and event carries the tenant envelope, and each handler re-reads the person's **current** membership and role right before each consequential action; if the right is gone it stops, records the reason and does nothing. The audit log notes who acted | `test/imports.test.ts` ("authority at run time": removed mid-import, removed before the first batch), `test/reports.test.ts` ("does not publish when the approver was demoted after approving"), `test/tasks.test.ts` ("cancels the run, and reads no orders, when the starter is removed"), `test/events.test.ts` (a removed member's subscription is deleted and nothing is sent) |
| 8 | **Oversized or malformed input** (a `limit` of 10 million rows, a 2 MB CSV, an injected string for an id) | Every tool input is a strict Zod schema with required fields, enums and length, range and format limits, validated before the tool runs; strict objects reject a company or user id; a CSV has a size and row limit | `test/hardening.test.ts` ("input validation"), the per-tool tests in `test/*-tools.test.ts` |
| 9 | **Secrets leak** into code, logs, errors or results | Secrets are Wrangler secrets (`.dev.vars` is git-ignored; only `.dev.vars.example` is committed). `BETTER_AUTH_SECRET` is read only in `src/auth.ts` and the webhook key derivation, `CONFIRMATION_KEY` only in `src/security/confirm.ts`. Failures are logged through one function that keeps only the kind of failure (never a row, a value or a connection string). The Worker holds no database password: it reaches Neon through Hyperdrive | `test/hardening.test.ts` ("secrets": no tool result, error or log line contains a secret; the sealed token holds none), `test/architecture.test.ts` ("secrets are read only where they are used"), `test/db.test.ts`, `test/security.test.ts` ("never hands the secret to a client") |
| 10 | **Abuse that runs up cost**: a loop of reads, a flood of writes | Per-person limits kept in a Durable Object named from the verified company and user: **20 write calls and 120 read calls per minute**, counted separately. Sign-in has Better Auth's own rate limit | `test/hardening.test.ts` ("rate limits"), `test/drafts.test.ts` ("the write limit"), `test/security.test.ts` ("rate limiting") |
| 11 | **Nobody can say who did what** | An **audit log**: one row per tool call with user, tool, time and outcome (`ok`, `pending`, `error`, `denied`, `limited`, `failed`), never arguments or results. The connector role can only `INSERT` and `SELECT`: it cannot change or delete a row. Admins read it with `list_audit_log` | `test/hardening.test.ts` ("the audit log"), `test/roles.test.ts` (grants read from the catalog), `test/rls.test.ts` |
| 12 | **A widget is used to attack the page** (script in a name, a hidden tool called from the iframe) | Widgets are React, which escapes text; no screen uses `innerHTML` or `dangerouslySetInnerHTML`. A widget can only call tools the same gate protects, so hiding a tool from the model protects nothing and nothing relies on it | `test/architecture.test.ts` ("no screen puts text into the page as HTML"), `test/widgets.test.ts` |
| 13 | **A webhook is used to reach inside** (a subscription to an internal address, a redirect, a forged delivery) | https only, default port, no credentials, no IP addresses, no private names, the endpoint is verified by a signed challenge, redirects are not followed, deliveries are signed (Standard Webhooks) and a removed person's subscription is deleted | `test/events.test.ts` |
| 14 | **The fork or a log is read by someone else** | No secret, connection string or token is committed. Logs hold no data | `.gitignore`, `.dev.vars.example`, the logging rule above |

### What is not covered (and why)

- **Confirmations are only as good as the client's form.** On the two-call route a model could call the second time without asking the person. The token stops *accidental* and *injected* repeats (it needs a first call that returned it, for the exact same arguments, from the same person, within five minutes), but it cannot make a model ask. Clients that show a form close this gap, and the tool descriptions tell the model to ask. A hostile client of an admin could always do what the admin can do.
- **The token itself is not single-use for tools that are safe to repeat.** `remove_member` and `approve_report` are idempotent; only `bulk_import_orders` is made single-use (the confirmation becomes the import's id).
- **No service identity exists yet** for scheduled work, because nothing is scheduled. If a cron job is added, it must run under its own identity with the least scope, and the audit log must say so (book lesson 20.14).
- **Prompt injection cannot be eliminated**, only limited. The server's job is to make sure that a model that follows an injected instruction still cannot do anything the person did not confirm and the role did not allow.

## 5. Secrets and how to rotate each

| Secret | Used for | How to rotate | What happens |
| --- | --- | --- | --- |
| `BETTER_AUTH_SECRET` | Signs sessions, encrypts Better Auth's stored signing keys, and (through a derived key) encrypts webhook subscription secrets | `openssl rand -base64 32 \| npx wrangler secret put BETTER_AUTH_SECRET`, then deploy | Everyone is signed out and must reconnect the connector; **webhook subscriptions can no longer be decrypted**, so subscribers must subscribe again |
| `CONFIRMATION_KEY` | Seals confirmations (`requestState` and `confirmation_token`) | `openssl rand -base64 32 \| npx wrangler secret put CONFIRMATION_KEY` | Confirmations in flight (at most five minutes old) are refused; the person asks again. Nothing else changes |
| The connector database password (`stockroom_app`) | Hyperdrive's login to Neon | `npm run db:connector:step` writes a new one into a git-ignored file; update the Hyperdrive config with it (`wrangler hyperdrive update`) | A few seconds of failed calls while Hyperdrive reconnects; nothing is stored in the Worker |
| The Cloudflare and Workers AI API tokens | Deploys, and the embedding scripts on your computer | Create a new token in the dashboard, replace the line in the git-ignored `.env.*` file, delete the old token | Nothing in the Worker changes |
| A secret that reached git or a chat | | **Rotate it at once.** Deleting the commit does not help: anyone may already have a copy | As above |

Never put any of these in a tool result, a log line, an error message or a prompt. `test/hardening.test.ts` ("secrets") fails if one appears.

## 6. How to check it by hand (quick walk-through)

1. **Refused request.** In Claude or ChatGPT as a company member (not an admin), ask: *"Remove someone from my company."* The server answers with a 403 and nothing is changed.
2. **Confirmation.** As an admin ask: *"Remove <a member's email> from my company."* The first answer is a summary and a confirmation token (or a form asking you to type the address), and the person is still listed. Say yes, and it is done. Try asking for a different address with the old token: it is refused.
3. **Injection.** Ask for the company's recent orders, after a customer was renamed to an instruction. The text is shown as data, with the security note, and nothing is changed.
4. **Audit.** As an admin ask: *"Show the audit log."* You see your own calls, including the refusals.
5. **Still works.** Ask the usual sales question; the server answers as before.
