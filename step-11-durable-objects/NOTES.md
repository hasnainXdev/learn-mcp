https://learn-mcp-step-11.codewithhasnainbro.workers.dev/mcp

# Step 11 notes: Per-user state with Durable Objects

## What I built

<!-- Rewrite this in your own words. Facts to draw on: -->
- A `UserState` Durable Object (`src/state/user-state.ts`), one per signed-in person, named `org:<orgId>:user:<userId>` by `tenantObjectName` from the verified identity (`src/state/user-object.ts`). No tool takes an object name, a company or a user as input.
- Four tools: `add_to_draft`, `view_draft`, `clear_draft` and `submit_draft`. The draft lives in the object. `submit_draft` checks it with the same rules and the same `createOrder` code as `create_order`, saves the order, and only then clears the draft.
- Retry safety: migration `0014` adds `draft_submissions` (company, draft id, order number). The order and that row are written in one transaction, so a retry after a dropped connection says "already saved" and creates nothing. Every edit to a draft gives it a new id, so an edited draft is a new order.
- A per-person write limit of 20 calls a minute (a sliding window kept in the object). Every tool that changes data checks it first: `create_order`, the four draft write tools, `update_company_settings`, `update_company_playbook`, `invite_member`, `remove_member` and `add_policy_document`. The error says how many seconds to wait and that retrying sooner fails.
- An alarm clears a draft left untouched for 24 hours. With no draft and no recent writes the object sets no alarm and stores nothing.

## Choices I made

<!-- One or two sentences each, in your words: why a Durable Object and not KV for the counter, why the name comes from the token, why the draft is cleared only after the order is saved, why Neon still holds the orders. -->

## What I found while building it

- A Durable Object takes calls one at a time, so 50 simultaneous calls to `consume` let exactly 20 through (`test/drafts.test.ts`). Workers KV could not promise that.
- The test suite makes hundreds of write calls as a few users, so it raises the limit with `WRITE_LIMIT_PER_MINUTE` (set only in `vitest.config.ts`). The rate-limit tests remove it and test the real 20.
- Sales data does not leave Neon: the draft is scratch state, and an order is a business record under row-level security.

## Deviations from the usual step setup

- `compatibility_date` stays at `2026-12-06`: the pinned workerd (wrangler 4.170.0) refuses anything later (same as steps 8 to 10).

- Step 11 runs on a second Cloudflare account (workers.dev subdomain `codewithhasnainbro`) because the first account reached its limit of 10 Hyperdrive configs. Earlier steps stay live on the first account.

## Reflection

<!-- Three lines, in your own words: what I learned, what was hard and how I got past it, what I will learn next on my own. -->
