https://learn-mcp-step-13.codewithhasnainbro.workers.dev/mcp

# Step 13 notes: Durable jobs with Cloudflare Workflows

## What I built

- `SalesReportWorkflow` (`src/reports/workflow.ts`, logic in `src/reports/run.ts`) is a Cloudflare Workflow bound as `SALES_REPORT` in the same Worker that serves `/mcp`. Its steps: `check-starter`, one `read-YYYY-MM` step per calendar month (a page of the year), `compute-report`, `save-report`, then `step.waitForEvent` for an approval, then `publish`.
- `start_sales_report` (from, to) records a row in the new `reports` table, starts the run with the tenant envelope (company, person, request) as its params and returns a run id at once.
- `get_report_status` reads the `reports` row (so any copy of the Worker answers the same way): status, the step it is on, a summary once the report is saved, and Cloudflare's own state for the run. Without a run id it lists the company's 5 latest runs.
- `approve_report` is for company admins only. It checks the run is `awaiting_approval` and sends the `report-approval` event with the approver taken from the token.
- Migration `0016` adds `reports` under forced row-level security like every business table.

## Choices I made

<!-- One or two sentences each, in your words: why a Workflow and not a queue or one big tool call, why one step per month, why the status lives in Neon, why publish re-checks both people. -->

## What I found while building it

- A step can crash after its work was done and be run again. `test/reports.test.ts` crashes `read-2026-02`, `save-report` and `publish` on purpose after they finish: there is still one report row and the numbers match the database.
- Code outside a `step.do` runs again every time the run resumes, so the run keeps side effects inside steps only.
- Authority at run time: the approver can be demoted or removed while the run waits (up to 7 days). `publish` asks the sign-in database again, right before publishing; tests demote the approver, remove the approver and remove the starter, and in each case nothing is published and the row says why.
- While `waitForEvent` waits the instance is paused: no CPU and no cost.
- The status row is the source of truth for the model. If a step fails after its retries the run marks the row `failed` with the step's name (never the database error).

## Deviations from the usual step setup

- `compatibility_date` stays at `2026-12-06`: the pinned workerd (wrangler 4.170.0) refuses anything later (same as steps 8 to 12).
- Step 13 runs on the second Cloudflare account (workers.dev subdomain `codewithhasnainbro`), like steps 11 and 12, because the first account reached its limit of 10 Hyperdrive configs.
- The tests run the Workflow's logic with a stand-in for Cloudflare's `step` (it saves results, retries and can crash a step on purpose) and a stand-in for the Workflow binding, so no real Workflow runs in the test suite. The real runs are checked in Claude and ChatGPT and the Cloudflare dashboard.

## Reflection

<!-- Three lines, in your own words: what I learned, what was hard and how I got past it, what I will learn next on my own. -->
what I learned: i learn how cloudfalare workflows work in the cloudfalre dashboard just similar events
what was hard and how I got past it: everything was good, i am proud
what I will learn next on my own: i will learn and and built mcp tasks