https://learn-mcp-step-19.tryfrelancer23.workers.dev/mcp

# Step 19 notes: Generative UI, an intent-driven sales dashboard

## What I built

- **`show_dashboard` tool** (`src/tools/show-dashboard.ts`): the model composes a screen from a fixed library of panels instead of navigating menus. It takes a title, a period preset (or a custom date pair) and 1 to 6 panels; each panel names one of ten approved sources and optionally a drawing kind and a row limit. Every figure is read in one read-only, tenant-scoped transaction, and the tool is linked to `ui://stockroom/dashboard.html` (`_meta.ui.resourceUri`).
- **Widget library** (`src/dashboard/panels.ts`, `widgets/dashboard.tsx`, `widgets/parts.tsx`): four kinds — KPI card, chart (columns or rows, with hatched bars for estimates), table and status list — plus reusable themed parts. Ten sources cover headline numbers with period-on-period change, monthly trend, a three-month forecast, best customers, best sellers, newest orders, the person's draft order (Durable Object), recent imports (Queue consumer rows), report runs (Workflow) and recent events. `SOURCE_GUIDE` is generated from the source list into the tool description, so the description and the code cannot drift.
- **Periods and forecast** (`src/dashboard/period.ts`, `src/dashboard/forecast.ts`, `src/dashboard/forecast-panel.ts`): presets such as `last_quarter` and `last_month` turn into exact dates on the server, so the model never does calendar arithmetic; `previousPeriod` supplies the comparison period. The forecast extends a straight-line trend over the last six complete months, never goes below zero, refuses fewer than three months, and marks its three bars as an estimate.
- **Intent wiring** (`src/skills/monthly-sales-review.ts`, `evals/prompts.json`, `scripts/evals.ts`): the monthly-sales-review skill now points at `show_dashboard` for whole-picture questions. Added 20 dashboard prompts (ids 31–50) to the choice eval, with `expectedPanels` so a dashboard is judged by the panels it chose, not just the tool name. `evals/MANUAL.md` has six fresh-chat prompts for Claude and ChatGPT.
- 928 tests pass (including `test/dashboard.test.ts`: periods, forecast, allowed kinds, exact figures matching `get_sales_summary`, draft/imports/reports/events, cross-tenant isolation and untrusted data), plus `npm run check:architecture` and `npm run typecheck`.

## Choices I made

- **Approved parts, not open HTML.** The model picks which panels to show and in what order (that is the generative part); the server fixes the sources, allowed kinds, row limits and query, so no tool input can become SQL or page code.
- **No dates computed by the model.** Period presets avoid off-by-one quarters and turn-of-year mistakes, and `from_date`/`to_date` are accepted only as a validated pair.
- **The forecast is always labelled an estimate** in the panel note, in the chart's hatched bars and in the text summary, so a rough trend is never mistaken for a recorded figure.
- **One transaction, and the draft read first.** Everything from Neon is read inside one `forTenant` transaction with the company set locally (`set_config(..., true)`); the draft comes from the person's Durable Object before that transaction because it does not live in Neon.

## What I found while building it

- **Neon and Cloudflare setup.** The `step-19` branch and the dedicated enterprise database inherited the 19 migrations from step 18, so there were no new migrations to apply. Set the `stockroom_app` connector password on both (`db:connector:step` and `db:connector:enterprise`) and checked both with `db:check:*`: login allowed, `bypassRls = false`, every business table has forced RLS.
- **Hyperdrive configs.** `learn-mcp-step-19` (`e1855290a14949fe80bd783f717a7e61`) and `learn-mcp-step-19-enterprise` (`37e8a018ec9f4f4caf609228fc984fbf`), both with query caching **disabled** (verified with `wrangler hyperdrive get`), bound as `HYPERDRIVE` and `HYPERDRIVE_ENTERPRISE`. The Worker holds no connection string; only the git-ignored connector files and the migration scripts do.
- **Seeded companies.** `learn-mcp-step-19-auth` is a fresh D1 database, so both clients signing in created new company IDs. Seeded each with the demo sales (120 orders, 244 order lines, $7,275.30) and embedded its policy documents and product descriptions:
  - **Shared:** Ali's company in ChatGPT (`elMPhHqT6gEbH7GrgJc9eavpmAiC7Vx0`), on the `step-19` branch with the `standard` policy set, no `tenants` row.
  - **Dedicated / enterprise:** zainab's company in Claude (`z0Rk1VvUwuAGEYi0NedoSH54QpqOh4Ht`), on the dedicated Neon database with the `cautious` policy set and a `tenants` row pointing at `HYPERDRIVE_ENTERPRISE`.
- **Screenshots.** `claude.png` and `chatgpt.png` show two different intents producing two different dashboard widgets in each client (asked in a fresh chat). The two companies hold different policy sets, so policy answers can differ between clients even when the dashboard figures match.
- `compatibility_date` stays at `2026-12-06` (the pinned workerd refuses later dates), like steps 8 to 18. Staging and a custom domain were not carried over from step 18; this step deploys one production Worker on `tryfrelancer23`.

## Practice questions

<!-- Practice: 1 _, 2 _, 3 _, 4 _, 5 _, 6 _, 7 _, 8 _, 9 _, 10 _ -->

## Reflection

<!-- Three lines, in your own words: what I learned, what was hard and how I got past it, what I will learn next on your own. -->

what I learned: i learned about generative ui dashboard
what was hard and how I got past it: nothing was harrd
what I will learn next on my own: i will learn about billing and distribution in mcp