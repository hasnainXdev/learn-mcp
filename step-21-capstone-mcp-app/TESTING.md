# Testing: commands, coverage and manual pass

## Local commands (from this folder)

| Command | What it checks |
| --- | --- |
| `npm run build:widgets` | Bundles the four React screens into `src/widgets/built.ts` and reports each size (all ~542–543 KB, under the 1,000,000-byte budget) |
| `npm run typecheck` | `wrangler types && tsc && tsc -p widgets` |
| `npm run check:architecture` | The 13 boundaries in `ARCHITECTURE.md` |
| `npm test` | Vitest in the Workers runtime against a throwaway Docker Postgres (or `TEST_DATABASE_URL` on localhost), with the real migrations applied |

## Integration suite (`test/inventory.test.ts`)

1. `lists seeded products for the signed-in company` — seeded data visible through `list_products`.
2. `blocks cross-tenant product access by RLS` — `stockroom_app` sees only company A when `app.tenant_id = A`, never B, and sees zero rows with no tenant set.
3. `requires confirmation before approving a purchase order` — first call returns `confirmation_required` and a sealed `confirmation_token`, nothing approved.
4. `refuses staff from updating settings` — fail-closed scope gate denies a staff member.
5. `marks injected supplier and order notes as untrusted data` — injected instruction text stays literal data and the result carries the untrusted mark on both `list_suppliers` and `list_purchase_orders`.

## Eval set

`evals/tools.json` and `evals/prompts.json` hold 25 realistic prompts from a stockroom worker and manager with expected tools and screens. `evals/MANUAL.md` is the client pass for Claude and ChatGPT: screens chosen from intent, confirmations, and role boundaries. Results are recorded in `NOTES.md`.

## CI

`.github/workflows/step-21.yml` runs the architecture check, typecheck and tests on every push/PR; on `main` it migrates and deploys to staging, then (after manual approval) to production, with smoke tests on both.
