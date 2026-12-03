https://learn-mcp-step-02.mcp-apps.workers.dev/mcp

# Step 02 notes: Tool design and a notes toolset in Workers KV

The step 01 server, with the demo tools replaced by four notes tools that store their data in a Workers KV namespace bound as `NOTES`.

| Tool | What it does | Annotations |
| --- | --- | --- |
| `list_notes` | Lists saved notes (id, title, date), oldest first, with `limit` (1 to 50) and `cursor` paging. | read-only, idempotent |
| `get_note` | Reads one note's full text by id. | read-only, idempotent |
| `create_note` | Saves a new note (`title` 1 to 100 characters, `body` 1 to 5000) and returns its id. | write, not destructive, not idempotent |
| `delete_note` | Permanently deletes one note by id. | write, **destructive**, idempotent |

Every tool returns a short text summary and `structuredContent` that matches its output schema. All four are `openWorldHint: false`.

## Screenshots

- Saving and listing: [`claude.png`](claude.png) and [`chatgpt.png`](chatgpt.png).
- Reading and deleting: [`claude-2.png`](claude-2.png) and [`chatgpt-2.png`](chatgpt-2.png).
- The confirmation each client shows before `delete_note` runs: [`claude-confirm.png`](claude-confirm.png) and [`chatgpt-confirm.png`](chatgpt-confirm.png).

## Why the notes are not kept in memory

Cloudflare can run many copies of the Worker at once, and any copy can be replaced at any time. A note saved in one copy's memory would be missing from the others and would vanish on a restart. This server also builds a new `McpServer` for every request, so nothing kept on it survives to the next call. Workers KV is shared by every copy and survives restarts. The cost is that KV is eventually consistent: a new note can take up to about a minute to show in `list_notes` from another location (`get_note` with the returned id works straight away). The `create_note` description says so.

## How the code is laid out

| File | What it does |
| --- | --- |
| `src/index.ts` | Creates the handler once with `createMcpHandler`. Unchanged from step 01. |
| `src/server.ts` | Builds a new `McpServer` per request, registers the four tools, and sets the server `title` ("My Notes") and `instructions`. |
| `src/notes.ts` | The shared Zod schemas, the note id and key format, the KV reads and writes, and the error helpers. |
| `src/tools/*.ts` | One file per tool. |
| `src/bad-examples/bad-note.ts` | A deliberately bad `create_note`. Nothing imports it. See [`COMPARISON.md`](COMPARISON.md). |
| `test/*.test.ts` | Vitest in the Workers runtime: concurrency for both kinds of client, the notes behaviour, error messages and a mocked KV failure. |

A note is stored under the key `note:<id>`. The id is 13 digits of milliseconds, a dash and 8 hex characters, so KV's alphabetical listing is also oldest first, and the id format can be checked with a regex. The title and date are also stored as KV metadata, so `list_notes` needs no read per note.

## Design choices

- **Names and descriptions say when to use each tool**, what it does not do, and which sibling to use instead (for example `get_note` points to `list_notes` when the id is unknown).
- **No enums.** KV cannot filter or sort, so a field like `order` or `category` would be invented. The schemas use length limits, an id regex and a bounded `limit` instead.
- **Errors are results, not throws.** A missing note and every invalid input return `isError: true` with a message that says what is wrong and what to do next (for example, a bad id points to `list_notes`). A KV failure is caught and returned as "temporarily unavailable", and the real error goes to the Worker's logs only.
- **An unknown `cursor` is not reported as an empty store.** The message says the cursor may be invalid, so the model starts again from the first page.
- **Server `instructions` and `title`.** In a fresh chat the model did not link "my notes" to the connector. Telling the server's purpose on connect, naming the connector "My Notes" and using the word "notes" in the prompt fixed it.

## Run, test and deploy

Run every command from this folder.

```bash
npm install
npm run dev          # wrangler dev; use the port it prints, then add /mcp
npm run typecheck    # wrangler types && tsc
npm test             # Vitest, inside the Workers runtime
```

`npm run dev` and `npm test` use a simulated KV namespace. To deploy, create a real one once and put its id in `wrangler.jsonc` under `kv_namespaces`:

```bash
npx wrangler kv namespace create learn-mcp-step-02-notes
```

```bash
npx wrangler login   # only if your login has expired
npm run deploy
```

The MCP URL is the one at the top: no trailing slash, because `/mcp/` and `/` return 404. After a deploy, remove and re-add the connector in Claude and ChatGPT, because clients can keep the old tool list.

## What I tried in Claude and ChatGPT

In a new chat with the connector named "My Notes":

1. Save a note that the supplier meeting moved to Thursday at 3pm. → `create_note`
2. What notes have I saved? → `list_notes`
3. What did I write in my note about the supplier meeting? → `get_note` (both clients may answer this from earlier in the same chat, so run it in a fresh chat to prove the tool is called)
4. Delete my supplier meeting note. → `delete_note`, after a confirmation (see the `-confirm` screenshots)

The same `destructiveHint: true` reached both clients, and both asked for confirmation before `delete_note` ran. Each client decides for itself what to do with a hint, and each shows its own prompt.

## Things to know

- `npm audit` reports 4 high findings, all in `ws` through `miniflare` (local dev tooling). `npm audit --omit=dev` finds 0. Do not run `npm audit fix --force`.
- `worker-configuration.d.ts` is generated by `wrangler types` (part of `npm run typecheck`). Re-run it after changing `wrangler.jsonc`, because it carries the `NOTES` binding type.
- Step 03 gets its own KV namespace and Worker. Nothing here is shared with it or with step 01.

## Reflection

- What I learned: i learned how tool naming and description matter more than the tool itself it is a deciding factor.
- What was hard and how I got past it: not hard for me i keep iteration when tool not call at first try then get the job done.
- What I will learn next on my own: i will how we can add resources and prompt in my worker.
