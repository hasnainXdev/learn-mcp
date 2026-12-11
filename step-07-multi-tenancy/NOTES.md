https://learn-mcp-step-07.mcp-apps.workers.dev/mcp

# Step 07 notes: multi-tenancy

## What I built

<!-- Rewrite this in your own words. Facts to draw on: -->
- Every request resolves company, user, role and tier once (`src/mcp-auth.ts`). No tool takes a company or user ID as input.
- A tenants table and a router (`src/tenant-router.ts`, `src/db.ts`) send shared-tier companies to the shared Neon database (row-level security, company set per transaction) and a dedicated company to its own Neon project through its own Hyperdrive config.
- New tools: `list_my_companies`, `get_company_settings`, `update_company_settings` (admin only, KV cache), `invite_member` and `remove_member` (admin only).
- `npm run db:migrate:all` runs the same migrations on every tenant database.
- `test/tenancy/` tries to reach company B from company A through every tool; `TENANCY.md` records the results.

## Choices I made

<!-- One or two sentences each, in your words: why shared RLS plus a dedicated tier, why its own Neon project, why no switch-company tool. See TENANCY.md. -->

## How to run it

```bash
npm install
npm run dev
npm test
npm run deploy
```

The checks I ran on the deployed server, and what came back, are in `DEPLOYED-CHECKS.md`. Results from my own run:

<!-- Fill in from your Claude and ChatGPT sessions: which prompts, what each returned, how many times /select-company loaded, and the tenant:where output before and after one write for A and one for B. -->

## Reflection

<!-- Three lines, in your own words. -->
- What I learned:i learned how multi tenancy work,,
- What was hard and how I got past it: hard was testing on different account and me stupid somehow got pass it, then finnaly done
- What I will learn next on my own: i learned how semantic search work using pg vector
