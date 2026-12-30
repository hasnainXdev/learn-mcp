# Changelog

One entry per production release, newest first. A release is a Worker version deployed to production; its id is in `npx wrangler deployments list`. Write what a customer or an operator would notice, not the commit list.

## Unreleased

## 1.0.0 (step 18): first production release

- Production and staging are separate Workers with their own databases, queues, Workflow and secrets.
- `GET /health` (public, no data) and `scripts/smoke.sh` for deploy checks.
- A pipeline that tests, deploys to staging, gates on the evals, and deploys to production after approval.
- Carries everything from steps 1 to 17: tools, screens, tenant isolation, background work, events, security hardening, logs and traces.
