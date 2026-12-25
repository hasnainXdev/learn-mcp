https://learn-mcp-step-14.codewithhasnainbro.workers.dev/mcp

# Step 14 notes: Long-running work with Tasks

## What I built

- The step 13 report Workflow is now also an MCP task. `generate_sales_report` (from, to) starts the same run. If the client declared the Tasks extension (`io.modelcontextprotocol/tasks`) the answer is a task handle (`resultType: "task"`); the handle IS the run id and the Workflow instance id. Any other client gets the run id and is told to use `get_report_status`.
- The server advertises the extension in `server/discover` and serves three methods the SDK does not have built in, registered as custom methods in `src/tasks/methods.ts`: `tasks/get`, `tasks/update` and `tasks/cancel`.
- `tasks/get` maps the run's status (read from the `reports` row in Neon, so any copy of the Worker answers the same): running is `working` (with "2 of 3 months read"), awaiting_confirmation is `input_required` (with an elicitation form in `inputRequests`), awaiting_approval and published are `completed` (the report is the `result`), refused, expired and failed are `failed` (with the reason), cancelled is `cancelled`.
- A report over more than 12 months (13 is the most allowed) makes the Workflow stop at a new step, `request-confirmation`, and wait (`step.waitForEvent`) for the person who started it. `tasks/update` sends their answer as an event. The Workflow then re-checks that the answer came from the starter and that the starter is still a member, and cancels the run (with a reason) otherwise, before reading any orders.
- `tasks/cancel` records the cancel, then terminates the Workflow instance. Only the starter or a company admin may cancel. A step still running cannot undo a cancel.
- Fallbacks for clients without Tasks: `start_sales_report`, `get_report_status`, `approve_report` (step 13), and the new `confirm_report` (the same answer as `tasks/update`).
- `show_report_task` and the `TaskStatus` screen (`widgets/task-status.tsx`): a progress bar while the run builds (real progress: one more month per step), a notice while it waits for the user, then the totals and top products and customers. It refreshes itself through `get_report_status`.
- Migration `0017` adds the statuses `awaiting_confirmation` and `cancelled`, and `steps_done` and `steps_total` for the progress bar.

## Choices I made

<!-- One or two sentences each, in your words: why the task id is the Workflow instance id, why a foreign task looks like a missing one, why the task completes when the report is built and not when it is published, why only the starter can answer the question. -->

## What I found while building it

- The SDK (2.4.0) has no support for the Tasks extension: its own `tasks/*` handling is for an older, experimental design. A tool can still return `resultType: "task"` (the SDK lets `tools/call` results carry other result types), and `tasks/get`, `tasks/update`, `tasks/cancel` can be registered as custom methods.
- The SDK takes `inputResponses` out of `tasks/update`'s params and puts them in `ctx.mcpReq.inputResponses`. Reading them from the params gets nothing.
- A task id from another company, a colleague's task for `tasks/update`, and an id that does not exist all give the same error ("Unknown task."), so a guessed id shows nothing. The tests compare the answers for equality.
- Support: Claude and ChatGPT may not send the Tasks capability yet, so in the chats `generate_sales_report` takes the fallback path. The task path itself is tested against the real Worker with a client that declares the extension (`test/tasks.test.ts`). In my own test, Claude and ChatGPT both took the fallback path (a run id and the step 13 tools; no task handle was shown), and Claude's first call showed a one-off "display error" even though the run had started and every later call worked. The real Cloudflare Workflow ran the whole path (see the dashboard: `check-starter`, `request-confirmation`, `wait-for-confirmation` for about five minutes, `check-confirmation`, thirteen `read-` steps). Check the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) for the current status.

## Deviations from the usual step setup

- `compatibility_date` stays at `2026-12-06`: the pinned workerd (wrangler 4.170.0) refuses anything later (same as steps 8 to 13).
- Step 14 runs on the second Cloudflare account (workers.dev subdomain `codewithhasnainbro`), like steps 11 to 13, because the first account reached its limit of 10 Hyperdrive configs.
- The tests run the Workflow's logic with a stand-in for Cloudflare's `step` and a stand-in for the Workflow binding, so no real Workflow runs in the test suite.

## Reflection

<!-- Three lines, in your own words: what I learned, what was hard and how I got past it, what I will learn next on my own. -->
what I learned: i learn what tasks are and currently won't rolled out yet offcially
what was hard and how I got past it: everything was goog
what I will learn next on my own: i will learn events