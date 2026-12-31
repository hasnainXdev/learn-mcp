# Testing plan: what is tested, by which layer, and what each layer catches that the others do not

Run everything with `npm test` (starts a throwaway Postgres in Docker, runs every test **inside the Workers runtime** with the real bindings), `npm run check:architecture`, and `npm run evals` (the model's choices; needs an Anthropic key).

| Layer | What it checks | Catches | Does **not** catch |
| --- | --- | --- | --- |
| **Unit tests** (`test/*.test.ts` that call modules directly) | Pure logic: CSV parsing, order checks, cursors, webhook URL rules, the report Workflow's steps with a stand-in for `step`, the confirmation seal | A wrong calculation, a bad edge case | That the pieces fit together, or that a client can use them |
| **Integration tests** (`call(...)` over `/mcp` as test users) | The whole Worker: token check, identity, the gate, the tool, Neon (with row-level security), the Durable Object, queue and Workflow stand-ins | A tool that works alone and breaks behind the gate, a wrong status code, a missing field in the answer | Whether the model **chooses** the tool |
| **Isolation tests** (`test/tenancy/*`, `test/rls.test.ts`, `test/security.test.ts`) | Company A attacks company B through every tool; the policies read from the catalog; token attacks | A leak across companies, a forged or foreign token | |
| **Tool-definition snapshot** (`test/tool-definitions.test.ts`, `evals/tools.json`) | The exact definitions a client is shown | A reworded description or schema shipped by accident | Whether the new wording still works (that is the evals) |
| **Evals** (`npm run evals`) | 30 realistic prompts: does a real model pick the right tool and arguments? Optionally a live read-only run through the Claude API's MCP connector | A description change that makes the model stop choosing a tool; overlapping tools | Widgets (the connector returns none): checked in the manual pass |
| **Manual pass** (Claude and ChatGPT, `evals/MANUAL.md`) | The widgets, the confirmations and the sign-in in real clients | What no automatic test sees | Regressions between passes |
| **Architecture check** (`scripts/check-architecture.sh`, `test/architecture.test.ts`) | The boundaries in `ARCHITECTURE.md` | A change that skips the tenant or leaks a secret | A rule broken inside an allowed file |
| **Logs and traces** (`OBSERVABILITY.md`) | What happens in production | What none of the above predicted | |

## Coverage by part of the server

| Part | Tested in |
| --- | --- |
| Every tool (32) | `test/*-tools.test.ts`, `test/tenancy/tools.test.ts` (an attack for each, and a guard that fails when a tool has none), `test/hardening.test.ts` |
| Resources, prompts, skills | `test/server.test.ts`, `test/skills.test.ts` |
| Widgets | `test/widgets.test.ts`, `test/architecture.test.ts` |
| Auth and tokens | `test/security.test.ts`, `test/mcp-auth.test.ts`, `test/oauth-flow.test.ts` |
| Per-person state (Durable Object) | `test/drafts.test.ts` (including the rate limits and the alarm) |
| Queue consumers | `test/imports.test.ts`, `test/events.test.ts` |
| Workflows and tasks | `test/reports.test.ts`, `test/tasks.test.ts` |
| Events | `test/events.test.ts` |
| Security fixes | `test/hardening.test.ts`, `SECURITY.md` |
| Logging and tracing | `test/observability.test.ts` |
