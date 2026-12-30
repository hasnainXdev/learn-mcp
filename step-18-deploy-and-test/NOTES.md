https://learn-mcp-step-18.tryfrelancer23.workers.dev/mcp

Staging (not for clients): https://learn-mcp-step-18-staging.tryfrelancer23.workers.dev/mcp

# Step 18 notes: Deploy and test

## What I built

- **Two environments**, production (`learn-mcp-step-18`) and staging (`learn-mcp-step-18-staging`), in `wrangler.jsonc` (`env.staging`). Each has its own address, secrets, D1 sign-in database, KV namespace, 4 queues, Workflow, Durable Object namespace, Hyperdrive config and Neon branch (`step-18` shared, `step-18` enterprise, `step-18-staging`). Wrangler does not inherit bindings into an environment, so every binding is written twice, and `test/environments.test.ts` fails if a staging binding ever points at a production resource, binds something production does not, or the config holds a secret.
- **Secrets per environment**: `BETTER_AUTH_SECRET` and `CONFIRMATION_KEY` are different in staging and production (a token or confirmation from one never works on the other), set with `wrangler secret put` (RELEASE.md). Nothing secret is in git or in CI.
- **Deploy scripts**: `npm run deploy:staging` and `npm run deploy:production` (the old `deploy` is gone, so nothing deploys to production by accident). `npm run smoke -- <url>` is a smoke test (`scripts/smoke.sh`) of `GET /health` (new, public, says only `{"ok":true}`), the 401 on `/mcp` with no token, and the discovery documents.
- **Pipeline** (`.github/workflows/step-18.yml` at the repo root): every push runs the architecture check, typecheck and the whole test suite (including the cross-company suite). A merge to main migrates and deploys staging and smoke-tests it, runs the **eval gate**, then waits for a person (the `production` environment's required reviewers) before it migrates and deploys production and smoke-tests it.
- **Eval gate**: `npm run evals` now exits 1 if the choice pass rate is below `EVAL_MIN_PASS_RATE` (default 0.85). In CI it runs only when the `ANTHROPIC_API_KEY` secret is set; without it the job prints a notice and the release goes ahead.
- **TEST-PLAN.md**: a checklist for every tool and screen in claude.ai, Claude Desktop and ChatGPT, including confirmations and a two-company isolation row. **RELEASE.md**: versioning and changelog, additive migrations, gradual rollout, what to watch in logs and traces for the first ten minutes, and rollback. **CHANGELOG.md** has the first entry.
- **Practice rollback** (RELEASE.md has the commands and the record): uploaded a second version, deployed it to 100%, smoke-tested, rolled back to the first version with one command, smoke-tested again, and checked `wrangler deployments list`.
- 919 tests pass.

## Choices I made

<!-- One or two sentences each, in your words: why staging has its own secrets and its own Neon branch, why migrations must be additive, why you roll back first and fix after, why a release needs a person's approval. -->

## What I found while building it

- **Staging uses one Hyperdrive config**, not two. Cloudflare's free plan allows 10 Hyperdrive configs per account and this account also hosts steps 16, 17, 19 and 20. Staging binds `HYPERDRIVE_ENTERPRISE` to the same config as `HYPERDRIVE`, so the code finds the binding it expects, and no staging company is placed on it. So staging tests the shared tier, not the dedicated one; the dedicated tier is covered by the test suite (a real second database) and by production.
- A rollback only moves which Worker code answers. It does not undo database migrations, so the migrations of a release must be additive: the old version has to keep working against the new schema.
- `wrangler secret put` creates a new Worker version each time, so the version live right after setup is not the one that `deploy` printed. The practice rollback used `wrangler deployments list` to find the right one.
- The cross-tenant suite runs in CI before every deploy against a throwaway Postgres with the same migrations and row-level security policies. It does not run over HTTP against staging (that would need real tokens in CI), so staging gets a manual isolation check from `TEST-PLAN.md` row 6.8.
- **A difference between the two clients that is not a bug.** In the production run, Claude (zainab) said the policy "doesn't mention damaged goods by name" and pointed at the closest rule, while ChatGPT (Ali) found a rule about damaged goods at "Returns policy, line 6". The two people are in different companies with different policy sets (zainab's is the "cautious" set, Ali's the "standard" one), and the search only ever reads the signed-in company's own documents. So the answers differ because the data differs, which is the tenant isolation working. When the same question is used to compare clients, both must use the same company's data.
- My own mistake worth recording: the whole step folder was wiped while I was building (a discard in GitHub Desktop), and I rebuilt it from step 17. Untracked work disappears on a discard, so commit early.

## Deviations from the usual step setup

- **No custom domain.** I do not have a domain in this Cloudflare account, so both environments use `workers.dev` addresses. The README asks for a custom domain; adding one means a `routes` entry with `custom_domain: true` and changing `BETTER_AUTH_URL`, after which every client reconnects (the sign-in issuer changes with the address).
- **Eval gate not exercised in CI**: no Anthropic key, so the gate is written and wired in but skipped with a notice.
- **The pipeline file has not run yet**: it needs the GitHub secrets and environments listed at the top of `.github/workflows/step-18.yml`, which are set in the fork on github.com.
- `compatibility_date` stays at `2026-12-06` (the pinned workerd refuses later dates), like steps 8 to 17.
- Step 18 runs on the **third Cloudflare account** (`tryfrelancer23`), like steps 16 and 17.

## Practice questions

<!-- Practice: 1 _, 2 _, 3 _, ... -->

## Reflection

<!-- Three lines, in your own words: what I learned, what was hard and how I got past it, what I will learn next on my own. -->

what I learned: i learned about deployment and testing
what was hard and how I got past it: nothing was hard
what I will learn next on my own: i will built generative UI dashboard