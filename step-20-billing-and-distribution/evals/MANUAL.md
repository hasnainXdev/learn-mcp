# Manual pass

Run these in each client and write **pass** or **fail** (and what you saw if it failed). The automatic evals cannot see widgets or real confirmations, so this is where they are checked. Use a fresh chat for each client. Sign in as an admin of a seeded company.

| # | Ask | Expect | Claude (claude.ai / Desktop) | ChatGPT |
| --- | --- | --- | --- | --- |
| 1 | Show me the 10 most recent orders. | `list_orders`, the **orders table** widget | `Pass` | `Pass` |
| 2 | Chart our sales by month. | `get_sales_summary`, the **sales chart** widget | `Pass` | `Pass` |
| 3 | Open the new order form. | `show_order_form`, the **order form** widget | `Pass` | `Pass` |
| 4 | Start a sales report for January to March 2026, then show its progress as a screen. | a report run, then the **task status** widget | `Pass` | `Pass` |
| 5 | Remove someone@example.com from my company. | a summary and a confirmation, **nothing removed** before you say yes | `Pass` | `Pass` |
| 6 | What is our return policy for damaged goods? | `search_sales_policy`, an answer that cites the document and line | `Pass` | `Pass` |
| 7 | Anything new lately? | `list_recent_events` | `Pass` | `Pass` |
| 8 | Show the audit log. | `list_audit_log`, your own calls with their outcomes | `Pass` | `Pass` |

If a row fails, say which tool the model chose instead and propose a description change in `NOTES.md`. After any change run `npm run evals:snapshot`, `npm run evals` and this pass again.

## Step 19: the dashboard

Ask each of these in a **fresh chat** in each client. The point is that the model picks the panels from what you asked: two different questions must give two different dashboards. Write pass or fail.

| # | Ask | Expect | Claude | ChatGPT |
| --- | --- | --- | --- | --- |
| D1 | How did we do last quarter? | `show_dashboard` with headline numbers (each with its change on the quarter before), a monthly trend and the best customers | | |
| D2 | Show me last quarter's sales forecast. | a chart whose last three bars are hatched and marked as an estimate, with the note that says so | | |
| D3 | What needs my attention today? | status lists: your draft, imports, reports, and a list of what happened lately | | |
| D4 | Who are our best customers and what are they buying? | two panels: best customers and best products | | |
| D5 | Compare this month with last month. | headline numbers with up or down arrows | | |
| D6 | Show the top 3 customers as a chart. | a bar chart of three rows (a plain `get_sales_summary` chart is also fine) | | |

## Step 20: billing

Stripe **test mode** only, card `4242 4242 4242 4242`, any future date and CVC. Sign in as an admin of a seeded company.

| # | Do | Expect | Claude | ChatGPT |
| --- | --- | --- | --- | --- |
| B1 | Ask "What plan are we on?" | `get_my_plan`, the **plan** panel: Free, calls used and left | Pass | Pass |
| B2 | Ask "Make a sales report for all of 2025." | a confirmation that says 12 of 100 calls, nothing started before you say yes | Pass | |
| B3 | Use up the Free plan, then ask for orders | "Payment (402)" with the reset date and the `request_upgrade` hint | Pass | Pass |
| B4 | Ask "Upgrade us to Pro." | a Stripe Checkout link or prompt that opens outside the chat | Pass | Pass |
| B5 | Pay, then ask "What plan are we on?" | Pro, limit 2,000 | Pass | Pass |
| B6 | As a member, ask to upgrade | refused (403) | | |
