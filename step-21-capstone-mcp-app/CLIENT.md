# CLIENT.md — Stockroom Inventory handover

> **Draft template.** Replace the interview lines and acceptance-test results with what your real client (or classmate playing one) actually says and does. Nothing here should be presented as a completed interview or passed test until you have run them.

## Discovery notes (30-minute interview)

**Client profile:** a small distributor or retailer (for example a classmate playing "Acme Parts Co", 8 staff, two managers, ~300 SKUs, suppliers with 5–9 day lead times).

| Question | Notes to capture in the interview |
| --- | --- |
| How do you track stock today? | `[spreadsheets / ERP / paper — record their exact words and pain points]` |
| Who decides what to reorder, and when? | `[who checks, how often, what signal triggers an order]` |
| How do suppliers state lead times and return rules? | `[where those terms live today]` |
| Who may approve a purchase order? | `[threshold and named approver]` |
| Where do you ask questions today? | `[Claude, ChatGPT, neither]` |
| What would make you trust it with real orders? | `[confirmation, audit log, ability to see who changed what]` |

**Draft finding to test:** staff need a fast answer to "what is low and what should we buy", while managers need a confirmation step and a trace of who approved a purchase order.

## One-page proposal

**Build:** Stockroom Inventory, a remote MCP app connected in Claude and ChatGPT. One company per tenant, `staff` and `manager` roles, products, stock movements, suppliers, purchase orders and per-company settings/playbooks in Neon under forced row-level security, sign-in through Better Auth + D1.

**Screens chosen from intent:** stock table, reorder form, purchase-order card, KPI dashboard.

**Included:** weekly reorder review procedure and per-company playbook; supplier-terms and catalog resources; `weekly_stock_check` starter prompt; confirmation before approving or cancelling a PO and before removing a member; structured logs, traces and a per-company audit log.

**Out of scope:** SSO, dedicated databases, document search by meaning, CSV imports, long-running approval workflows, background events and self-serve Stripe billing. Those were considered and left out because the client does not need them yet; see `NOTES.md`.

**Price:** `$79/month per company` (up to 25 staff, 50,000 tool calls), `$149/month` for higher volume. Setup and training included. Cost basis: Cloudflare Workers/D1/KV/Hyperdrive roughly $0–$5/month at this volume; a shared Neon branch roughly $0–$20/month (verify current list prices); the rest covers maintenance, support and margin. Sold as a monthly service, invoiced rather than self-serve.

## Demo feedback

**Status:** Pending live demo. Record date, who attended, what they asked, and what you changed afterwards:

- Date / participants: `Pending`
- What worked: `Pending`
- What confused them: `Pending`
- Changes made after feedback: `Pending`

## Acceptance tests (in the client's words)

Ask the client to try these in their own chat and mark **pass** or **fail** with what they saw.

| # | Acceptance test in the client's words | Result |
| --- | --- | --- |
| 1 | "Ask what is low on stock and get a table of the items I need to reorder." | Untested |
| 2 | "Ask for the inventory dashboard and see our SKU count and stock value." | Untested |
| 3 | "Ask to open the reorder form and see the low-stock items ready to order." | Untested |
| 4 | "Ask to approve a draft purchase order and be asked to confirm before anything changes." | Untested |
| 5 | "Sign in as a staff member and try to change company settings; be refused, and show the audit log as a manager." | Untested |
