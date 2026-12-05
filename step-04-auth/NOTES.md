# Step 04: Adding authorization with Better Auth and D1

Live `/mcp` URL: https://learn-mcp-step-04.mcp-apps.workers.dev/mcp

## What I built

The notes server from step 3, now behind sign-in.

| Piece | How it works |
| --- | --- |
| Sign-in | Better Auth is the OAuth server, in the same Worker, with its data in Cloudflare D1 (`learn-mcp-step-04-auth`). People sign in with an email and a password of at least 12 characters. |
| How clients register | Claude and ChatGPT use Client ID Metadata Documents (CIMD): their client ID is an https address, and the server fetches the document there. Dynamic Client Registration is switched off. |
| Companies and roles | The `organization` plugin. A first sign-in creates a personal company, and the person is its `admin`. The other role is `member`. |
| The company a connection is for | Chosen on a page during connection, stored with the person's consent, and put in the access token as `https://stockroom.example/org_id`. Tools never take a company or user id as input. |
| Protecting `/mcp` | `requireMcpAuth` checks the token's signature, issuer, audience and expiry. With no valid token the answer is a 401 with a `WWW-Authenticate` header that points to the discovery document. |
| The person's role | Read from the membership table on every request, never kept inside the token. A demotion or removal takes effect on the next call. |
| Notes | Workers KV keys are `org:<orgId>:user:<userId>:note:<noteId>`, and listing uses only that prefix. Each person sees only their own notes. |
| Admin tool | `list_company_members` lists the people in the company. A member gets a `Forbidden (403)` tool error. |
| Screens | `/sign-in`, `/select-company` and `/consent`, plain HTML served by the Worker. They check the signed request Better Auth sends, and have a strict Content-Security-Policy. |

## How a connection works

1. The client sends the person to `/api/auth/oauth2/authorize`.
2. Better Auth sends them to `/sign-in` (a signed copy of the request travels with them).
3. If they belong to more than one company, `/select-company` asks which one.
4. `/consent` shows what the app says it is, where it identifies itself and the company it is for. They approve.
5. The client trades the code for a token and calls `/mcp` with it.

I cannot open `/sign-in` by hand: it only works when a connector sends me there.

## What I tested

- `npm test`: 91 tests pass in the Workers runtime. They cover the whole connect flow (sign up, choose a company, approve, get a token, call `/mcp`), tokens that must be refused, notes that must stay private, the admin tool, rate limiting and the CIMD fetcher.
- The CIMD fetcher is our own, because Better Auth's is Node-only. It refuses 301, 302, 303, 307 and 308 (and any other 3xx) but lets 304 Not Modified through, because the plugin revalidates a cached document with `If-None-Match`. There is a test for each.
- On the deployed server: no token gives 401 with discovery info, the real Claude and ChatGPT client IDs are accepted, and the server recorded one approved connection for each client.

## What the security review found and fixed

| Finding | Fix |
| --- | --- |
| Password guessing was not rate limited (8 wrong tries all returned 401). Better Auth turns rate limiting on only when `NODE_ENV` is `production`, which a Worker does not set. | Rate limiting on, with the counts kept in D1 so all Worker instances share them. |
| A missing `BETTER_AUTH_SECRET` would fall back to a default secret that is in Better Auth's public source. | The Worker refuses to run without a secret of 32 or more characters, and without a clean https address. |
| A person removed from a company could still be given new tokens when a client refreshed. | Membership is checked when a token is issued or refreshed, as well as on every `/mcp` call. |
| Preview URLs were on by default. | Switched off in `wrangler.jsonc`. |
| The discovery documents had no CORS headers. | Public CORS on `/.well-known/*` only. |
| An unexpected error after sign-in could show a raw error page. | A plain JSON-RPC error, with the detail in the logs. |

## Limits I know about

- Any valid token can call any tool: there are no per-tool scopes yet.
- Email addresses are not verified, because there is no email service. An email is not proof of who someone is.
- There is no way to invite someone into an existing company. Everyone who signs up gets their own company, so the `member` role is only tested by adding members straight to the database.
- A Worker cannot pin the address a hostname resolves to, so the CIMD fetcher cannot fully stop a public name that points at a private address. It relies on Cloudflare not routing a Worker's requests to private networks, which I have not tested.
- Better Auth 1.7 does not check a token's `typ` header (1.8 will). Real tokens carry `typ: at+jwt`, and the paths that could issue a look-alike token are switched off.
- ChatGPT's client ID cannot be fetched from `npm run dev` (it gets a 403 bot check), so ChatGPT must be tested against the deployed server.

## Connecting from the clients

- **Claude:** I signed in and approved the connection. I saved a note, listed my notes and read it back. `claude.png` shows this. `sign-in.png` shows our sign-in page.
- **ChatGPT:** I signed in and approved the connection. I saved a note, listed my notes and read it back. `chatgpt.png` shows the tool calls.

## Reflection

- What I learned: i learned how tenant isolation work in mcp and how we secure the data of tasks with per request authrization using betterauth and much more!
- What was hard and how I got past it: nothing was hard at all in this step i frst revise my betterauth understanding the specificaly learn the mcp oauth since its different from what i was doing in browser level application!
- What I will learn next on my own: i will lern more about relational DB what they have to do with MCP in terms of data proccessing and retrivel
