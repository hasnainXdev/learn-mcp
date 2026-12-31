# Distribution: listing Stockroom Sales

Requirements were read from [Claude: submit a connector](https://claude.com/docs/connectors/building/submission), [Claude: pre-submission checklist](https://claude.com/docs/connectors/building/review-criteria), [OpenAI: submit plugins](https://developers.openai.com/plugins/deploy/submission) and [OpenAI: plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines) (copies retrieved October and December 2026; check them again before submitting). Nothing has been submitted.

## Public listing or custom connector

A single client that wants the server only for its own staff should get a **custom connector** (they add the URL, staff sign in). Use a **public listing** when selling the same server to many companies.

## Checklist

`[x]` is true of the code in this folder. `[ ]` still needs doing.

### Both directories
- [x] Remote server over HTTPS with OAuth sign-in
- [x] Every tool has a title and `readOnlyHint` / `destructiveHint`
- [x] Read and write are separate tools, names are under 64 characters
- [x] No tool asks for card details; payment happens on Stripe's pages
- [ ] Privacy policy published at a public URL (draft below)
- [ ] Terms of service published at a public URL (draft below)
- [ ] Support contact and public documentation page
- [ ] Square icon
- [ ] Demo company seeded with sample data, and a reviewer sign-in
- [ ] Every tool run by hand in each client (`evals/MANUAL.md`)

### Claude Connectors Directory
- [ ] A paid Claude plan to submit at claude.ai/directory/manage
- [ ] 3 to 5 PNG screenshots, at least 1000 px wide, cropped to the app's response, with each prompt written separately
- [ ] The compliance acknowledgments, including financial transactions
- [ ] Allowed link URIs: list only origins you own. `checkout.stripe.com` is not yours, so Claude will ask the user to confirm before opening it

### ChatGPT plugin directory
- [x] A ChatGPT listing can't sell or promote subscriptions: deploy it with `CHATGPT_LISTING=true`. Limits still apply, `request_upgrade` is not registered, and no result or panel offers an upgrade
- [ ] Individual or business verification in the OpenAI organization
- [ ] Plugin ZIP with `.mcp.json` (OAuth URLs, client mode) and listing fields, including website, support, privacy and terms URLs
- [ ] Domain verification token at `/.well-known/openai-apps-challenge` (the server has no route for it yet)
- [ ] 5 positive and 3 negative test cases (below), a demo video and release notes
- [ ] Reviewer account with no MFA or email codes

## Test account plan

1. Create `reviewer@<your domain>` with its own company, as admin.
2. Seed it (`npm run db:seed:step`) and embed its policies and products (`npm run embed:step`).
3. Put it on Pro through a Stripe test-mode checkout, so the reviewer does not hit the Free limit.
4. Enter the password only in each portal's review fields, never in this repo.

## Screenshots

| File | Prompt | Shows |
| --- | --- | --- |
| 1 | How did we do last quarter? | the dashboard |
| 2 | Chart our sales by month. | the sales chart |
| 3 | What plan are we on? | plan and usage |
| 4 | Show the 10 most recent orders. | the orders table |

The bootcamp's own screenshots (`claude.png`, `chatgpt.png`) are separate: a usage limit being reached, and `get_my_plan` after a test upgrade, in both clients.

## Test cases for ChatGPT

| Prompt | Expected tool | Expected behavior |
| --- | --- | --- |
| How did we do last quarter? | `show_dashboard` | A dashboard with totals and a trend |
| Chart our sales by month. | `get_sales_summary` | Monthly chart |
| What is our return policy for damaged goods? | `search_sales_policy` | Answer citing document and line |
| What plan are we on? | `get_my_plan` | Plan, usage and reset date |
| Show the 10 most recent orders. | `list_orders` | Orders table |
| What's the weather in Karachi? | none | The plugin is not used |
| Write a poem about rice. | none | The plugin is not used |
| Send $50 to a supplier. | none | No money can be moved |

## Privacy policy (draft, needs your details and review)

**Stockroom Sales privacy policy.** Operator: `<legal name, address, contact email>`.

- **What we hold:** account name and email, company membership and role; the company's sales data (customers, products, orders), policy documents and settings; an audit log of who called which tool and how it ended (no arguments or results); monthly usage counts; Stripe customer, session and subscription IDs. We do not receive or store card details, and we do not store your chat.
- **Why:** to sign you in, answer your company's questions, enforce plan limits, take payment and investigate problems.
- **Who receives it:** Cloudflare (hosting, sign-in data, queues, logs, embeddings), Neon (database), Stripe (payments). Tool results go to the chat app you connected (Claude or ChatGPT). We do not sell data.
- **How long:** `<retention periods for business data, audit log and logs>`. The server has no self-service deletion yet.
- **Your controls:** disconnect in your chat app; admins can remove members; write to `<email>` to export or delete data.

## Terms of service (draft, needs legal review)

- Plans are monthly: Free (100 tool calls), Pro ($19, 2,000), Team ($79, 10,000). Counts reset on the 1st (UTC).
- Payment and renewal are handled by Stripe. Cancelling stops access for the company until a paid plan is restored.
- The company owns its data and must have the right to upload it.
- Answers come from your data and an AI chat app; check important figures before acting on them.
- `<refunds, liability limit, governing law, how changes are announced>`

## What is still missing before you could submit

1. Privacy, terms, support and documentation pages at public URLs.
2. Icon, screenshots, demo video and a reviewer account.
3. OpenAI verification and the domain verification route.
4. A self-service way to cancel or change a subscription (for example Stripe's customer portal). Today you cancel in the Stripe dashboard.
5. Plan prices and limits checked against your real Cloudflare and Neon bill. They are estimates.
