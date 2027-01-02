# Release: staging, production and rollback

## One-time setup

1. Create separate Cloudflare resources for `learn-mcp-step-21` and `learn-mcp-step-21-staging`: D1 auth databases, KV namespaces (`SETTINGS_KV`), Hyperdrive configs pointing at separate Neon branches, and GitHub Actions secrets (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `STAGING_DATABASE_URL`, `PRODUCTION_DATABASE_URL`).
2. Replace the placeholder IDs in `wrangler.jsonc`.
3. Set Worker secrets once per environment (never in git). `.env.cloudflare` holds `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`; `npm run cf -- <wrangler command>` loads it:
   - `npm run cf -- secret put BETTER_AUTH_SECRET`
   - `npm run cf -- secret put CONFIRMATION_KEY`
   - both again with `--env staging` for staging.
4. In GitHub, create `staging` and `production` environments; enable **Required reviewers** on `production`.

## Release checklist

1. `npm test`, `npm run typecheck`, `npm run check:architecture` all green locally.
2. Push to `main`; CI runs the same checks, then migrates D1 and Neon for staging, deploys `npm run deploy:staging`, and runs `bash scripts/smoke.sh <staging-url>`.
3. Run the manual eval in `evals/MANUAL.md` against staging in Claude and ChatGPT; record results in `NOTES.md`.
4. Approve the `deploy-production` job; CI migrates production D1 and Neon, deploys, and runs the production smoke test.
5. Confirm the live `/mcp` URL in Claude and ChatGPT, and update the first line of `NOTES.md`.

## Database and connector steps (local or manual)

- `npm run db:migrate` / `db:migrate:step`: apply `db/migrations/` to the dev / step-21 Neon branch.
- `npm run db:seed` / `db:seed:step`: insert the two demo companies into that branch.
- `npm run db:connector` / `db:connector:step`: set a random password for `stockroom_app` and write the git-ignored connector string used by Hyperdrive.

## Rollback

Cloudflare's Deployments tab can pin the previous Worker version. If a migration caused the problem, restore the Neon branch to its pre-release snapshot before redeploying the previous version, because a new column or RLS policy may not be compatible with the old code. Never roll back by dropping tables on a shared branch.
