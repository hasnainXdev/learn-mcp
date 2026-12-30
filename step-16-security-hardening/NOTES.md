https://learn-mcp-step-16.tryfrelancer23.workers.dev/mcp

# Step 16 notes: Security hardening

## What I built

- **SECURITY.md**: the threat model (assets, attackers, entry points) and 14 ranked risks, each with its fix and the test that proves it, a table for rotating every secret, what is NOT covered, and a short manual check for Claude and ChatGPT.
- **One gate around every tool** (`src/security/guard.ts`). `createServer` replaces `registerTool` on its own `McpServer` before registering anything, so a new tool cannot forget a rule. The gate: (1) checks the tool's **scope**, (2) rate-limits **read** tools, (3) writes an **audit** row, (4) **marks** results that can carry people's text as untrusted.
- **Scopes per tool** (`src/security/scopes.ts`): `stockroom:read`, `stockroom:write`, `stockroom:admin`. They are **derived from the caller's current role in the database**, not read from the token. A tool with no entry is refused, and a test fails if a registered tool has none. The tool's own role check stays as the second guard.
- **Confirmations for the three tools this server cannot undo** (`src/security/confirm.ts`): `remove_member`, `approve_report` (publishes) and `bulk_import_orders` (adds orders). The first call does nothing. A client that declared elicitation gets `input_required` with a form asking the person to type a word (the address, `PUBLISH`, the row count). Every other client gets the **two-call route**: a summary and a sealed `confirmation_token`. The state is sealed by the SDK's `createRequestStateCodec` (HMAC, key = the new `CONFIRMATION_KEY` secret, 5 minutes), bound to the company, person and request type by the codec, and to the tool and a digest of the arguments by us (inside the payload, compared again in the tool).
- **Audit log** (migration `0019_audit_log.sql`, forced row-level security, connector can only INSERT and SELECT): one row per tool call with user, tool, time and outcome (`ok`, `pending`, `error`, `denied`, `limited`, `failed`), never arguments or results. Admins read it with the new tool `list_audit_log`.
- **Read rate limit**: 120 read calls per person per minute, counted separately from the 20 writes (same Durable Object, a second bucket).
- **Untrusted text marked** (`src/security/untrusted.ts`): results of 12 tools get a security note as a second content block and `_meta["stockroom/untrusted-text"]`.
- **Architecture rules** in `test/architecture.test.ts`: no code forwards a user's token, `secureTools` runs before the first registration and only `server.ts` builds an `McpServer`, the three destructive tools call `requireConfirmation` before they write, no screen uses `innerHTML`, and each secret is read only where it is used.
- **Tests**: `test/hardening.test.ts` (new, 36 tests) plus the updated older suites. 908 tests pass.

## Choices I made

<!-- One or two sentences each, in your words: why scopes come from the role and not the token, why the first call to a destructive tool does nothing, why the seal covers the tool and arguments as well as the person, why the audit log never holds arguments. -->

## What I found while building it

- `requireScopes()` from the SDK checks the scopes in the **token** and answers with an HTTP challenge that sends the client back through sign-in. Claude and ChatGPT only ask for the standard sign-in scopes, and a role an admin grants is not something a user can consent to, so it does not fit. I wrote a small gate instead. What `requireScopes` leaves to us is the part that matters here: the role check against the database.
- `createRequestStateCodec` only binds what its `bind(ctx)` callback returns, and `ctx.mcpReq` does not carry the tool name or the arguments. So the company, person and method are bound by the codec, and the tool name and an argument digest are sealed **inside the payload** and compared again in the tool. Without that, a confirmation for one email would also confirm another.
- A confirmation seal is valid until it expires, so a replay inside five minutes would repeat the action. `remove_member` and `approve_report` are idempotent; `bulk_import_orders` is not, so the confirmation itself becomes the import's id and a replay collides with the first import and is refused.
- Elicitation (`input_required`) is only used for requests that carry the 2026-07-28 client capabilities with `elicitation`. A 2025-era request would make the SDK try to push a question to the client, which a stateless Worker cannot do. Those clients get the two-call route. **Claude and ChatGPT take the two-call route today.** In my own test, Claude asked to remove a person and the audit log shows `remove_member` as `pending` (the summary and token, nothing done) and then the confirmed call; ChatGPT checked the member list itself and found nobody to remove, so it never reached the confirmation. The first `list_audit_log` in a new company is empty, because a call is recorded after it finishes; the rows appear from the second call on.
- The older tests call the three destructive tools and expect the action. The shared test helper `callTool` now plays the person who says yes (calls again with the token), and `callToolRaw` shows the confirmation step itself.
- The input schemas were already tight (limits, enums, formats, strict objects). I added tests for oversized `limit`, `csv`, `email` and token values and for extra company or user ids on strict tools, and a `confirmation_token` length limit.
- Background work already re-checked authority (steps 12 to 15). The tests for a removal mid-run are in `test/imports.test.ts`, `test/tasks.test.ts` and `test/events.test.ts`, and for a demotion in `test/reports.test.ts`. I did not add new ones. There is still no scheduled job, so no service identity was needed.

## Deviations from the usual step setup

- `compatibility_date` stays at `2026-12-06`: the pinned workerd (wrangler 4.170.0) refuses anything later (same as steps 8 to 15).
- Step 16 runs on a **third Cloudflare account** (workers.dev subdomain `tryfrelancer23`), because the first and second accounts are at their limit of 10 Hyperdrive configs.
- A new Wrangler secret, `CONFIRMATION_KEY`, in addition to `BETTER_AUTH_SECRET`.

## Reflection

<!-- Three lines, in your own words: what I learned, what was hard and how I got past it, what I will learn next on my own. -->
what I learned: i learn security hardening patterns, understanding ai decisions
what was hard and how I got past it: it was simple
what I will learn next on my own: i will learn testing and observablity