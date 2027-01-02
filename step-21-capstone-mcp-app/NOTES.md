LIVE /MCP URL: `https://learn-mcp-step-21.stockroom-capstone.workers.dev/mcp` (deployed 2027-01-02; POST /mcp returns 401 missing-authorization when unauthenticated, as expected).

# Step 21: Stockroom Inventory — NOTES

## Product and scope

Stockroom's sales assistant is selling, and its customers now want inventory and purchasing too. Stockroom Inventory is a remote MCP app for small distributors and retailers: staff ask Claude or ChatGPT what to reorder, what arrived, what is low, and which purchase orders need approval; the right screen appears in the chat.

- **Core rows implemented:** remote server + 19 tools with annotations and recoverable errors; sign-in and many companies with `staff`/`manager` roles; tenant isolation everywhere; 3NF business data; four intent-driven screens; security hardening; tests, eval set, structured logs and traces; staging/production deploy and CI; a price.
- **Two light extras chosen and justified:**
  1. **Reference data and starter prompts** — `stockroom://suppliers/terms`, `stockroom://products/catalog` and the `weekly_stock_check` prompt. *Need:* staff repeatedly ask about supplier return rules and catalog SKUs without wanting a form. *Why simpler isn't enough:* plain tools would return untitled rows; resources and a prompt give the model stable, discoverable starting points. *Cost:* negligible (two parameterized SQL reads per request, no new service). *Fallback:* all facts are also available through `list_suppliers` and `list_products`.
  2. **Know-how** — `weekly-reorder-review` skill plus per-company playbooks (`get_company_playbook`, `update_company_playbook`). *Need:* "do the weekly reorder review" is a procedure, not a single lookup, and each company has its own reorder rules and approvers. *Why simpler isn't enough:* a fixed prompt cannot carry per-company rules without leaking one company's policy into another's chat. *Cost:* two reads from Neon, cached company settings in KV, no new service. *Fallback:* on clients without Skills over MCP, the model uses plain `list_products`, `list_suppliers`, `view_reorder_form` and `create_purchase_order`, and reads the playbook with `get_company_playbook`.
- **Extras left out (one line each):**
  - Company SSO: no customer asked for their own identity provider; Better Auth email sign-in covers the two demo companies.
  - Enterprise tier dedicated database: no large retailer requires physical separation; shared tables with forced RLS meet the brief.
  - Search by meaning (pgvector): supplier terms are short structured fields, not a document corpus; no cited-document answers are promised.
  - Fast, slightly stale KV cache of the catalog: products change on every receipt, so stale catalog rows would be wrong; only company settings are cached.
  - Durable Objects (draft PO, rate limits): a PO is drafted in one form screen and stored in Neon on submit; no multi-message draft or per-user rate limit was requested.
  - Queues (bulk CSV import): no CSV import in the brief.
  - Workflows (PO approval with waiting): approval is a single confirmed action; no delivery wait or reminder loop was requested.
  - Tasks (month-end report): no long-running report was requested.
  - Events (`stock.low`, `po.approved`, `delivery.received`): no one asked for pushed alerts.
  - Self-serve billing and Stripe: sold as a per-company monthly service, invoiced rather than self-serve.
  - Directory listing: not yet ready for public directory review.

## Architecture

```mermaid
flowchart LR
  C["Claude / ChatGPT"] -->|Bearer token| W["Cloudflare Worker<br/>src/index.ts → /mcp"]
  W --> A["requireMcpAuth<br/>src/mcp-auth.ts"]
  A --> D1[("D1 auth<br/>users, members, roles")]
  A --> G["secureTools gate<br/>src/security/guard.ts"]
  G --> T["19 tools + resources<br/>+ prompt + skill"]
  T --> DB["src/db.ts<br/>forTenant / SET_TENANT_SQL"]
  DB --> HD["Hyperdrive"]
  HD --> PG[("Neon Postgres<br/>forced RLS, stockroom_app")]
  T --> KV[("SETTINGS_KV<br/>org:orgId:settings")]
  G --> AUD[("audit_log<br/>in Neon")]
  T --> UI["4 MCP App screens<br/>ui://stockroom/*.html"]
  UI --> C
```

Boundaries are written in `ARCHITECTURE.md` and enforced by `scripts/check-architecture.sh` (13 rules). Tenancy is detailed in `TENANCY.md`, the threat model in `SECURITY.md`, observability in `OBSERVABILITY.md`, and the release process in `RELEASE.md`.

## Setup steps for a new client

1. Create a fresh Cloudflare D1 database, KV namespace and Hyperdrive config, plus a new Neon branch; put their IDs in `wrangler.jsonc` (and the staging block).
2. Copy `.dev.vars.example` to `.dev.vars` and set `BETTER_AUTH_SECRET` and `CONFIRMATION_KEY` with `openssl rand -base64 32` each; set `BETTER_AUTH_URL` to the Worker's HTTPS origin. Put the Neon owner connection string in git-ignored `.env.dev` (local) and `.env.step-21` (step-21 branch).
3. Run `npm install`, `npm run db:migrate`, `npm run db:connector`, `npm run db:seed` (repeat `:step` variants for the step-21 branch).
4. Run `npm run dev` and test locally; run `npm test`, `npm run typecheck`, `npm run check:architecture`.
5. For production: put `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in `.env.cloudflare`, then `npm run cf -- secret put BETTER_AUTH_SECRET` and `CONFIRMATION_KEY` (also with `--env staging`), then `npm run deploy:staging` and `npm run deploy`. Follow `RELEASE.md`.

Two seeded demo companies (`org_stockroom_demo_a` / Acme Parts and `org_stockroom_demo_b` / Beacon Supply) are created by `npm run db:seed`, each with suppliers, categories, products, stock movements, a draft PO, supplier terms, settings and a playbook.

## Evaluation and verification

**Local results (2027-01-01):**

| Check | Result |
| --- | --- |
| `npm run build:widgets` | Pass — stock-table 542 KB, reorder-form 543 KB, po-card 542 KB, kpi-dashboard 542 KB (all under 1 MB) |
| `npm run typecheck` | Pass |
| `npm run check:architecture` | Pass — 13 rules, no boundary crossed |
| `npm test` | Pass — 5/5 tests in `test/inventory.test.ts`: seeded products, cross-tenant RLS with `stockroom_app`, confirmation before PO approval, staff refused settings update, supplier/PO note injection marked untrusted |

`evals/tools.json` and `evals/prompts.json` contain 25 realistic prompts from a stockroom worker and a manager with expected tools and screens. `evals/MANUAL.md` is the client pass.

**Live client results (2027-01-02):** Both clients connected to `https://learn-mcp-step-21.stockroom-capstone.workers.dev/mcp` with seeded company data. The four intent-driven screen prompts in `evals/MANUAL.md` (rows 1–4) passed in both clients: stock table, KPI dashboard, reorder form and PO card. Screenshots committed as `claude.png` and `chatgpt.png`. The remaining manual rows (5–12) and the full 25-prompt set were not run.

| Client | Prompts passed | Screens verified | Confirmations | Role boundaries |
| --- | --- | --- | --- | --- |
| Claude (claude.ai / Desktop) | 4/4 (MANUAL rows 1–4) | stock-table, kpi-dashboard, reorder-form, po-card | Not tested | Not tested |
| ChatGPT (custom MCP server) | 4/4 (MANUAL rows 1–4) | stock-table, kpi-dashboard, reorder-form, po-card | Not tested | Not tested |

**Evidence links:** demo video (up to 3 min) — PENDING; project defence (up to 10 min) — PENDING; screenshots `claude.png` and `chatgpt.png` — committed in this step folder.

## Known limits and fallbacks

- Skills over MCP, Tasks and Events may not be supported in every client; every capability has a plain-tool path (`evals/MANUAL.md` row 5 documents the skill fallback).
- Settings are cached in KV for 300 seconds; a settings update writes Neon first, then the cache, so another company can never read a stale entry across tenants.
- The Worker uses one shared Neon branch and forced RLS; there is no dedicated-database enterprise tier in this build.
- Elicitation forms are used only when the client declares the capability; all other clients use the sealed two-call `confirmation_token` flow.

## Three-minute demo script

1. **0:00–0:30 — Intent to screen.** In Claude, ask "What products are low on stock?" Show the **stock table** screen and point to the low-stock rows.
2. **0:30–1:00 — Different intent, different screen.** Ask "Give me the inventory dashboard." Show the **KPI dashboard**. Ask "I need to reorder low stock items." Show the **reorder form**.
3. **1:00–1:40 — One tool end to end.** Ask "Create a purchase order for 40 M8 Bolts from Northline Parts", then "Approve our weekly replenishment purchase order." Show the confirmation before anything changes and the resulting **PO card** screen.
4. **1:40–2:20 — Tenant isolation.** Switch to the second seeded company (Beacon Supply) and show that Acme Parts' products and POs do not appear; show the RLS test passing in `npm test`.
5. **2:20–3:00 — Governance and handover.** Show a staff member refused a manager-only settings change, the `audit_log`, and the price in `CLIENT.md`.

## Price and the service to sell first

**Suggested price:** `$79/month per company` for up to 25 staff and 50,000 tool calls per month, including setup, the four screens, the weekly reorder review and support; `$149/month` for higher volume. **Cost basis (verify current list prices before handover):** Cloudflare Workers, D1, KV and Hyperdrive stay within the free or low-usage tier at this volume (roughly $0–$5/month); a shared Neon branch is roughly $0–$20/month depending on the plan; the remainder covers maintenance, client support and margin. A dedicated Neon branch for an enterprise customer would be quoted at cost plus the same margin.

**Service to sell first:** I would first sell a *Weekly Stock & Reorder Review* to small distributors and retailers who already use Claude or ChatGPT and currently track stock in spreadsheets or an ERP they dislike. The offer is $79/month per company for a reviewed reorder list and confirmed purchase orders — a result for the stockroom team, not a software seat to administer.

## Practice questions

Ungraded practice from the step README: not answered yet.

Reflection (draft — edit these three lines in your own words):
What I learned: the capstone is an exercise in choosing boundaries, not adding technologies.
What was hard and how I got past it: making forced RLS and sealed confirmations pass real tests instead of plausible-looking code; I ran the Workers-runtime suite and fixed the database and architecture checks one failure at a time.
What I will learn next on my own: how to instrument client-side eval runs and review model screen choices with real stockroom staff.
