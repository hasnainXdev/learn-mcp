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
