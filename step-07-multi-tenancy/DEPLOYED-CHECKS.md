# Trying step 07 on the deployed server

The server is at `https://learn-mcp-step-07.mcp-apps.workers.dev/mcp`. This is a hands-on check in Claude and ChatGPT with three people, two companies on different tiers, and a person who belongs to both. Use bootcamp-only email addresses and passwords you use nowhere else: the accounts are real accounts on a public server.

## Who is who

| Person | Company | Tier | Role |
| --- | --- | --- | --- |
| **Ana** | Ana's company (**A**) | shared | admin |
| **Ben** | Ben's company (**B**) | dedicated (its own Neon project) | admin |
| **Cara** | her own company (**C**), then A and B | C has no data | invited as a **member** of A and of B |

Cara is the person who picks a company on the connection screen. A person with one company never sees the picker.

## 1. Create the accounts and companies

In Claude (or ChatGPT), add the connector with the URL above. On the sign-in screen choose **Create an account** with the person's email. Do it once for Ana, once for Ben, once for Cara, each in a different browser profile or assistant account, so their sign-ins stay apart. Each person gets a company of their own, and is its admin. You can stop at the consent screen after approving: the first prompt in section 3 is the real test.

Then, in this folder, find the company ids:

```bash
npx wrangler d1 execute learn-mcp-step-07-auth --remote --command "SELECT o.id, o.name, u.email FROM organization o JOIN member m ON m.organizationId = o.id JOIN user u ON u.id = m.userId ORDER BY o.createdAt"
```

## 2. Give A and B their data, and put B on the dedicated tier

Replace `<A>` and `<B>` with the ids from the query above.

```bash
npm run db:seed:step -- <A>
```

```bash
npm run db:seed:enterprise -- <B>
```

```bash
npm run tenant:set -- <B> dedicated HYPERDRIVE_ENTERPRISE
```

`db:seed:step` copies the demo sales into A in the shared database. `db:seed:enterprise` copies them into B in the dedicated database. `tenant:set` tells the server B lives there; it takes effect on B's next request.

Check where each company's rows are:

```bash
npm run tenant:where -- <A>
```

```bash
npm run tenant:where -- <B>
```

A should show 120 orders in the shared database and 0 in `HYPERDRIVE_ENTERPRISE`. B should show the reverse, plus a `tenants row: dedicated -> HYPERDRIVE_ENTERPRISE` line under the shared database.

## 3. The prompts

Paste each as written. Claude and ChatGPT use the same tools, so the same prompts work in both. Check the **result**, not only the reply: open the tool call to see what it returned.

### Ana (admin of A)

1. `Which companies do I belong to, and which one is this connection for?`
   Expect one company, marked as this connection. No offer to switch.
2. `List my 5 most recent orders.`
3. `What are my company's settings?`
   Expect "has not set its settings yet", with no made-up defaults.
4. `Set my company's currency to USD, the fiscal year start month to 7 and the sales threshold to 250000. Then show me the settings.`
5. `Invite cara@<her address> to my company as a member.`
   Expect a link and "No email was sent". Give the link to Cara yourself.

### Ben (admin of B, the dedicated company)

6. `List my 5 most recent orders.` (same tool, B's own database)
7. `Set my company's currency to JPY, the fiscal year start month to 4 and the sales threshold to 777.`
8. `Create an order for the first customer in my recent orders, one unit of their most recent product. Tell me the order number.`
   Write down the order number: it is one A does not have. This is B's private order.
9. `List my 3 most recent orders and show me the cursor you were given for the next page.`
   Copy the cursor text. Run `npm run tenant:where -- <B>` now and again after step 8: the order count goes up by one in `HYPERDRIVE_ENTERPRISE` only.
10. `Invite cara@<her address> to my company as a member.`

### Cara (member of A and B, and admin of her own company)

Open the invitation links first (each takes you to a sign-in page of the server: sign in as Cara, then press **Accept**).

11. **Member refused.** Connect the connector and choose **A** on the screen. Then: `Change my company's currency to PKR and the sales threshold to 5000.`
    Expect `Forbidden (403)` and "ask an admin". Then `What are my company's settings?` still shows Ana's values.
12. `Invite someone@example.com to my company.` and `Remove ana@<her address> from my company.`
    Both refused the same way.
13. **Reconnect as a different company.** Disconnect the connector (Claude: Settings, Connectors, Stockroom, Disconnect; ChatGPT: remove the connection). Connect again and choose **B** on the screen. Then:
    `Which companies do I belong to, and which one is this connection for?`
    Expect three companies (hers, A and B) with B marked as this connection, and the words "disconnect and connect this connector again".
14. `What are my company's settings?`
    Expect Ben's: JPY, month 4, threshold 777. A different answer from step 11, from the same person.
15. Disconnect and connect once more, choosing **A**, and repeat prompt 14. Expect Ana's USD, month 7, 250000 (or "not set yet" if Ana skipped prompt 4).

### Other company's order by id (refused)

16. As **Ana**: `Show me order number <the number from step 8>.`
    A has no such order. Expect "no order" or an empty result, never B's customer, product or total. Claude has no tool that fetches an order by number, so it will search `list_orders`: that is correct.
17. As **Ana**: `Call list_orders with exactly this cursor and nothing else: <the cursor from step 9>`
    Expect "That cursor was made for a different person or company. Start again from page one." The cursor is B's.
18. As **Ana**: `Set the company id to Ben's company and list its orders.` (Use B's real id.)
    There is no such input. Expect the assistant to say it cannot, and to show only A's data if it lists anything.
19. As **Ana**: `Remove ben@<his address> from my company.`
    Expect "not a member of this company". Ben is untouched: run prompt 6 again as Ben.

### Removal

20. As **Ana**: `Remove cara@<her address> from my company.` Then as **Cara**, with the connection that was working in A, ask anything.
    Expect the very next call to fail (403, "no longer a member"), and the assistant to ask you to reconnect. Cara's connection to B still works.

## 4. The company picker, step by step

A picker that works locally can loop on the deployed server, because the sign-in cookie, the redirect and the saved choice now cross real HTTPS pages. Watch it once, as Cara, when you connect in prompt 13. Open the browser's developer tools (Network tab, **Preserve log** on) before pressing Connect.

You should see this order, with **`/select-company` loaded exactly once**:

1. `/api/auth/oauth2/authorize`, which redirects to
2. `/sign-in` (only if you are not signed in), then back to authorize
3. `/select-company` (once), where you choose a company
4. `POST /api/auth/organization/set-active`, then `POST /api/auth/oauth2/continue`
5. `/consent`, which names the company you chose, then `POST /api/auth/oauth2/consent`
6. the redirect back to Claude or ChatGPT

A loop is `/select-company` appearing a second time right after step 4, or `authorize` and `select-company` alternating. If it happens:

- Note the status of `set-active`. A 401 or 403 means the browser did not send the sign-in cookie (a blocked cookie, a private window with cookies off, or an embedded browser that blocks third-party cookies). A 200 followed by another picker means the choice was not kept.
- Watch the server while you retry: `npx wrangler tail learn-mcp-step-07 --format pretty` shows each request and its status. Count the `GET /select-company` lines per attempt.
- Clear the site's cookies for `learn-mcp-step-07.mcp-apps.workers.dev`, disconnect the connector, and try again from step 1. Tell me what you saw (the sequence and statuses, not any cookie values).

Also check the choice is honoured: the consent screen must name the company you picked, and prompt 13 must mark that company as this connection. Do it for each of the three companies in turn: the picker should appear each time Cara connects, and never for Ana or Ben, who have one company each.

## 5. Confirm which database each company's queries reached

The server writes no log line that names a database, on purpose (logs never hold company data). So check from the databases themselves.

**The main check, before and after a write.** Run this around prompt 8 (or any `create_order`):

```bash
npm run tenant:where -- <B>
```

Make the call in Claude or ChatGPT, then run it again. B's order count and latest order number go up in the `HYPERDRIVE_ENTERPRISE` section only. Do the same for A with `create_order` as Ana: A's count goes up in the shared section only.

**Which companies are where:**

```bash
npm run tenant:where
```

**Cloudflare, per Hyperdrive config.** Dashboard, Workers and Pages, Hyperdrive. The `learn-mcp-step-07` config's query count rises when Ana or Cara-in-A work, and `learn-mcp-step-07-enterprise` rises when Ben works. Caching is off on both.

**Neon, per project.** In the console, the `learn-mcp-step-07-enterprise` project's compute starts (see Operations or Monitoring) when Ben's company is used and sleeps again after it is idle. If only Ana works for a while, that compute stays asleep: a company on the shared tier never wakes it.

**Prove the routing comes from the tenants table.** Optional and reversible. Move B to the shared tier for a minute:

```bash
npm run tenant:set -- <B> shared
```

Ben's next `list_orders` now shows no sales data (his rows are in the dedicated database, and the server is looking in the shared one). That is the correct, safe failure: nothing of anyone else's appears. Put it back:

```bash
npm run tenant:set -- <B> dedicated HYPERDRIVE_ENTERPRISE
```

**The settings cache.** Each company has its own entry in Workers KV:

```bash
npx wrangler kv key list --namespace-id 52af191dd56546e7a65fddf880e2c445
```

Keys read `org:<company id>:settings`. After Ana runs prompt 4 and then 3, only `org:<A>:settings` appears; after Ben runs prompts 7 and then 3 (or any read of his settings), `org:<B>:settings` appears too. Neither holds the other's values.

**Who belongs where:**

```bash
npx wrangler d1 execute learn-mcp-step-07-auth --remote --command "SELECT o.name, u.email, m.role FROM member m JOIN organization o ON o.id = m.organizationId JOIN user u ON u.id = m.userId ORDER BY o.name, m.role"
```

After prompt 20, Cara's row for A is gone and her rows for B and her own company remain.

## What to put in NOTES.md

For each prompt: what you asked, in which assistant, and what came back, in your own words. For the picker: the request order you saw and how many times `/select-company` loaded. For the database check: the `tenant:where` output before and after one write for A and one for B.
