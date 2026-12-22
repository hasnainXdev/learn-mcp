https://learn-mcp-step-09.mcp-apps.workers.dev/mcp

# Step 09 notes: generative UI with MCP Apps

## What I built

<!-- Rewrite this in your own words. Facts to draw on: -->
- Three React screens in `widgets/`: an **orders table** (`list_orders`), a **sales chart** (`get_sales_summary`) and a **new-order form** (`show_order_form`, which saves through `create_order`). `npm run build:widgets` bundles each one, with React and the ext-apps code inside, into a single HTML page (about 540 KB each) that the Worker serves as a `ui://stockroom/*.html` resource.
- The tools point at their screen with `_meta.ui.resourceUri` (via `registerAppTool`), and every tool still returns a text answer and structured data, so a chat that cannot draw screens works as before.
- The screens call tools back through the host only (`app.callServerTool`): the table pages with `list_orders`, the chart regroups with `get_sales_summary`, the form saves with `create_order`. They hold no token and no company: the host adds the signed-in user's, so a screen can only ever see and change that company's data.
- Only standard MCP Apps APIs are used (`@modelcontextprotocol/ext-apps` 2.2.0): no `window.openai`, no outside network, no storage.

## Choices I made

<!-- One or two sentences each, in your words: why the form opens with show_order_form instead of making create_order draw it, why the chart is plain HTML and not a chart library, why the screens never take a company or price, what the text answer behind each screen is for. -->

## What I found while building it

- A `<form>` submit does nothing in a sandbox without `allow-forms`, and a host may sandbox that way, so the Create order button is a plain click handler.
- The ext-apps React hook sets the host's colours but not the page's light or dark theme; the page sets `data-theme` itself from the host context. Without that, dark text showed on a dark chat.
- Declaring `color-scheme: light dark` in the page made the browser guess the theme from the browser, not from the host. The page now declares only what the host says.
- The cross-tenant suite had a test that failed the moment the server offered any resource. It now allows exactly the three fixed screens, which hold no company data and are byte-for-byte the same for every company (`test/widgets.test.ts`).
- `src/widgets/built.ts` is generated, git-ignored, and skipped by the architecture scans; `typecheck`, `test`, `dev` and `deploy` build it first.

## Deviations from the usual step setup

- `compatibility_date` stays at `2026-12-06`: the pinned workerd (wrangler 4.170.0) refuses anything later (same as step 8).

## How to run it

```bash
npm install
npm run build:widgets   # also runs before test, dev, deploy and typecheck
npm test
npm run deploy
```

## Reflection

<!-- Three lines, in your own words: what I learned, what was hard and how I got past it, what I will learn next on my own. -->
I learned how we can actually make generative using just the basic functionality of charts, bars and tables and can make uncluttered structure
i tired my best testing and analyzing if there are any flaw by client or server but this step was quite simple, i just have to test how the client side of AI generate and source the response
i will learn the diff between skills and mcp
