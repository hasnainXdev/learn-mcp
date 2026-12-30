# Release checklist

Two Workers, one codebase: **staging** (`learn-mcp-step-18-staging`) and **production** (`learn-mcp-step-18`). A release goes to staging first, always. Production is only ever deployed from the pipeline after a person approves it (or by hand, in an emergency, with the same steps).

## One-time setup (per environment)

Secrets are set once per environment and never live in git or CI:

```bash
# production
openssl rand -base64 32 | npx wrangler secret put BETTER_AUTH_SECRET
openssl rand -base64 32 | npx wrangler secret put CONFIRMATION_KEY
# staging: DIFFERENT values, so a token or confirmation from one can never work on the other
openssl rand -base64 32 | npx wrangler secret put BETTER_AUTH_SECRET --env staging
openssl rand -base64 32 | npx wrangler secret put CONFIRMATION_KEY --env staging
```

Each environment has its own D1 database, KV namespace, queues, Workflow, Durable Object namespace, Hyperdrive config and Neon branch (`wrangler.jsonc`; `test/environments.test.ts` fails if a staging binding points at a production resource). Staging holds fake companies only: seed it with `npm run db:seed:staging`, never copy production data into it.

## Before a release

1. **Version and changelog.** Add the entry to `CHANGELOG.md` under *Unreleased*: what a customer or an operator will notice. Pick the number: patch for a fix, minor for a new tool or screen, major for a removed or renamed tool or anything a client must change.
2. **Tests pass** locally (`npm test`, `npm run check:architecture`) and in CI.
3. **Tool definitions.** If a description or schema changed on purpose: `npm run evals:snapshot`, commit `evals/tools.json`, and run `npm run evals` (or let CI's eval gate run it). A renamed or removed tool is a **breaking change**: say so in the changelog.
4. **Migrations are additive.** The database changes before the code does, and the old version keeps running against it for a while (during a gradual rollout, and after a rollback). So: add columns and tables, never drop or rename what the previous version reads. Remove things one release later.
5. **Deploy to staging** (the pipeline does it on a merge to main, or `npm run deploy:staging`), then `npm run smoke -- <staging url>`.
6. **Run `TEST-PLAN.md`** on staging in each client you changed something for (all three for a release with any tool, screen or sign-in change). Include the isolation row: two companies, no leak.

## Releasing

1. **Approve** the production job in GitHub (Actions, the run, *Review deployments*). It migrates D1 and both Neon databases, deploys, and smoke-tests production.
2. **Gradual rollout (for a risky change).** Upload without deploying, then send a small share of traffic to the new version:

   ```bash
   npx wrangler versions upload --message "1.1.0: what changed"
   npx wrangler versions deploy <new-id>@10% <current-id>@90%
   ```

   Watch the logs for ten minutes (below). If clean, `npx wrangler versions deploy <new-id>@100%`. Gradual rollout does not work for a version that changes Durable Object classes or Workflow classes: those go out in one step, so test them harder on staging.
3. **Tag it.** Move the *Unreleased* entry in `CHANGELOG.md` under the new number and date.

## What to watch for the first ten minutes

In the dashboard, **Workers & Pages, learn-mcp-step-18, Observability** (see `OBSERVABILITY.md`):

- **Logs:** filter `outcome = failed` or `errorType = exception` (a tool threw), then `outcome = error`, `denied` and `limited` for a jump compared with before the release.
- **Traces:** a `tool <name>` span with a long `neon.transaction` child means the database; slow `queue.send` or `workflow.create` means those services.
- **Metrics:** requests, error rate and CPU time for the Worker, compared with the hour before.
- **Queues and Workflows dashboards:** messages in a dead-letter queue, or failed Workflow runs.
- **A real client:** ask one question in Claude and one in ChatGPT.

## Rolling back

If anything above looks wrong, **roll back first, then find the bug through the pipeline**:

```bash
npx wrangler deployments list           # the versions, newest first
npx wrangler rollback <previous-version-id> --message "rolling back 1.1.0: why"
npm run smoke -- <production url>
```

A rollback changes only the Worker's code. **It does not undo database migrations**, which is why migrations are additive (step 4 above), and it does not bring back data. Secrets and bindings stay as they are. After a rollback, write what happened under *Unreleased* in `CHANGELOG.md`, fix the bug on a branch, and release the fix the normal way.

## Practice rollback

Done once, on production, so the first real rollback is not the first. What I did and saw (2026-12-30):

1. `npx wrangler deployments list` showed the live version `bf2963f2…` (call it A).
2. `npx wrangler versions upload --message "practice release: no code change"` made version B `510e258c…`.
3. `npx wrangler versions deploy 510e258c…@100% --yes` put B on all traffic. `npm run smoke` passed.
4. `npx wrangler rollback bf2963f2… --message "practice rollback" --yes` put A back on 100% of traffic in one step. `npm run smoke` passed again.
5. `npx wrangler deployments list` then showed three deployments in order (A, B, A again), each with its message.

Nothing about the data changed: a rollback only moves which Worker code answers.
