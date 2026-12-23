https://learn-mcp-step-10.mcp-apps.workers.dev/mcp

# Step 10 notes: Skills over MCP

## What I built

<!-- Rewrite this in your own words. Facts to draw on: -->
- Two skills, served with the SDK's Skills extension (`@modelcontextprotocol/server/ext/skills`, attached in `src/server.ts`): the shared **monthly-sales-review** (a procedure over `get_company_settings`, `get_sales_summary` and `list_orders`, plus `references/review-template.md`) and a per-company **company-playbook**.
- The company-playbook is built on every request from the caller's company's row in `company_playbooks` (migration `0013`, forced row-level security like every business table). Its address is the same for every company (`skill://company-playbook/SKILL.md`) and holds no company id: the company comes from the verified token.
- `update_company_playbook` (admin only, strict input, 600 characters per part, no control characters) stores three plain-text parts: sales targets, product terms and sign-off steps.
- Skill lists and files are returned with `cacheScope: "private"` and `ttlMs: 0`.
- The extension has no version field. The skill entry carries a SHA-256 digest of each file's content, so editing a playbook changes the digest, and a client that approved the old skill sees changed content and asks again.

## Choices I made

<!-- One or two sentences each, in your words: why the playbook text is quoted data in a fenced block and not part of the instructions, why the name and description are fixed in code, why the shared skill is a procedure while per-call limits stay in tool descriptions, why the skill address has no company id. -->

## What I found while building it

- The skills library validates frontmatter strictly: a description containing `: ` must be quoted, or `skills/list` fails for everyone. Both descriptions are worded to need no quoting.
- Server-side checks cannot decide whether free text is "an attack". So the design does not try: the text is stored as data with hard limits, shown inside a fence it cannot close (longer than any run of `~` in it), under a heading that says it is data, with the instructions written in code; the tools keep their own role and confirmation checks whatever the text says. `test/skills.test.ts` has an injection test for it.
- The 2025 protocol has no cache fields, so `cacheScope` appears only for 2026-07-28 clients.
- Adding the extension adds one resource template, `skill://{+path}`; the cross-tenant test that insisted on "no templates" now allows exactly that one, and `test/skills.test.ts` covers it.

## Deviations from the usual step setup

- `compatibility_date` stays at `2026-12-06`: the pinned workerd (wrangler 4.170.0) refuses anything later (same as steps 8 and 9).

## Reflection

<!-- Three lines, in your own words: what I learned, what was hard and how I got past it, what I will learn next on my own. -->
I learned how cross company check works, skills over mcp usage and chatgpt doesn't support direct skill load from mcp resource so we figured out another tool.
I did say everything was smooth and simple, i got some challenges but keep trying and eventually acomplished
i will learn durable objects in mcp