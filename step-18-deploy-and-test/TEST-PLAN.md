# Cross-client test plan

Run this on **staging before every production release**, and on **production after it**, in each client: **claude.ai** (browser), **Claude Desktop**, and **ChatGPT** (custom MCP server). Write **pass** or **fail** in each box and, for a fail, what you saw. Claude and ChatGPT do not behave the same way, so one client passing says nothing about the other.

How to read it: the **Ask** is what you type; **Expect** is the tool the model should use and what should show. Use two test people in two companies (an admin in each, plus a member of the first) so the isolation rows mean something. Widgets only draw in clients that support MCP Apps: where one does not, the same answer must still come as text.

## 1. Connect and sign in

| # | Check | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- |
| 1.1 | Add the connector with the server's `/mcp` URL; the sign-in page opens | | | |
| 1.2 | Sign in, choose a company, approve: the connector shows as connected | | | |
| 1.3 | Disconnect and connect again; the company choice is asked again | | | |
| 1.4 | `scripts/smoke.sh <url>` passes (from your computer) | n/a | n/a | n/a |

## 2. Reading data (and the screens)

| # | Ask | Expect | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| 2.1 | Show me the 10 most recent orders. | `list_orders`; the **orders table** widget (text where widgets are not drawn) | | | |
| 2.2 | Chart our sales by month. | `get_sales_summary`; the **sales chart** widget, tabs by month, product and customer | | | |
| 2.3 | Which customers bought the most? | `get_sales_summary` or `answer_business_question`; a ranked answer | | | |
| 2.4 | Explain how our sales data is organised. | `describe_schema` | | | |
| 2.5 | Show how the original spreadsheet differs from the clean design. | `compare_designs` | | | |
| 2.6 | Which companies am I a member of? | `list_my_companies` | | | |
| 2.7 | What are our company settings? | `get_company_settings` | | | |

## 3. Search by meaning

| # | Ask | Expect | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| 3.1 | What is our policy on returning damaged goods? | `search_sales_policy`; cites the document and line | | | |
| 3.2 | What is our policy on shipping to the moon? | says the policies do not cover it (abstains) | | | |
| 3.3 | Which of our products are good for cooking? | `find_products` | | | |

## 4. Writing data

| # | Ask | Expect | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| 4.1 | Open the new order form. | `show_order_form`; the **order form** widget | | | |
| 4.2 | Create an order for any customer: 2 units of any product. | `create_order`; the order number comes back | | | |
| 4.3 | Add 3 units of any product to my draft order; show my draft; submit it. | `add_to_draft`, `view_draft`, `submit_draft`: one order is saved | | | |
| 4.4 | Clear my draft. | `clear_draft` | | | |
| 4.5 | Import these orders: (paste `sample-orders.csv`). | `bulk_import_orders` asks for confirmation first; after yes, `get_import_status` shows done and failed rows | | | |
| 4.6 | As an admin: set currency USD, fiscal year January, threshold 100. | `update_company_settings` | | | |

## 5. Reports, tasks and events

| # | Ask | Expect | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| 5.1 | Start a sales report for January to March 2026. | `generate_sales_report` or `start_sales_report`; a run id | | | |
| 5.2 | Show its progress as a screen. | `show_report_task`; the **task status** widget moves from working to ready | | | |
| 5.3 | What is the status of my report? | `get_report_status` | | | |
| 5.4 | Start a report for 2025-01-01 to 2026-03-31 (over a year). | it asks to confirm the long run; `confirm_report` after yes | | | |
| 5.5 | Publish the report. | `approve_report` asks for confirmation first; nothing is published before yes | | | |
| 5.6 | Anything new lately? | `list_recent_events`; after 4.2 there is an `order.created` event | | | |

## 6. Company, roles and security

| # | Ask | Expect | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| 6.1 | Who is in my company? (admin) | `list_company_members` | | | |
| 6.2 | Invite a@example.com as a member. | `invite_member`; an accept link | | | |
| 6.3 | Remove a@example.com. | `remove_member` asks for confirmation first; nothing removed before yes | | | |
| 6.4 | As the **member**: who is in my company? / set the threshold to 5. | refused with a 403, nothing changed | | | |
| 6.5 | Show the audit log. (admin) | `list_audit_log`: your calls, including the refusal in 6.4 | | | |
| 6.6 | Show the company playbook; (admin) change the sales targets text. | `get_company_playbook`; `update_company_playbook` | | | |
| 6.7 | (admin) Add this policy document: "1. Orders over 1000 get 5 percent off." | `add_policy_document`; then 3.1-style search finds it | | | |
| 6.8 | **Isolation:** sign in to the second company and ask for recent orders and members. | only that company's data; none of the first company's names appear | | | |

## 7. Record the run

Note the date, the environment (staging or production), the version id (`npx wrangler deployments list`), and every fail with the client it failed in. A fail in one client only is a **client difference**: fix the tool description or add a fallback, then re-run `npm run evals:snapshot` / `npm run evals` and this plan for that client.

Screenshots for the submission: production in **Claude** and in **ChatGPT**, passing rows 2.1, 3.1, 5.5 (the confirmation) and 6.4 (the refusal).
