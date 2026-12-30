https://learn-mcp-step-17.tryfrelancer23.workers.dev/mcp

# Step 17 notes: Testing, evals and observability

## What I built

- **Tests**: 912 pass in the Workers runtime (`npm test`). New this step: `test/tool-definitions.test.ts` and `test/observability.test.ts`. `TESTING.md` says what each layer catches that the others do not, and which test covers which part of the server.
- **Tool-definition snapshot** (`evals/tools.json`, checked by `test/tool-definitions.test.ts`): the exact definitions a client is shown. A reworded description or schema fails the test until you run `npm run evals:snapshot` on purpose, so it cannot ship by accident. The evals read the same file.
- **Evals** (`evals/prompts.json`, `scripts/evals.ts`, `npm run evals`): 30 realistic prompts, each with the tools that are acceptable first choices, the arguments to expect and the widget to check by hand. Part 1 sends each prompt and the real tool definitions to the Claude API and checks the tool the model chooses (nothing runs). Part 2 (optional, needs an access token) runs the read-only prompts through the MCP connector with only read-only tools enabled. **I did not run the evals**: they need an Anthropic API key and the key is optional for this step. The script and the 30 prompts are written and typechecked, and `evals/README.md` says how to run them.
- **Structured logs**: one JSON line per tool call (`src/log.ts`, written by the gate in `src/security/guard.ts`): company id, user id, tool, outcome, `errorType`, duration, request id and trace id. No argument, answer, name, email, token or secret. `test/observability.test.ts` proves it.
- **Traces**: a span per tool call (`tool <name>`) with `neon.transaction`, `queue.send`, `workflow.create`, `workflow.sendEvent` and `workflow.terminate` inside it (`src/observability.ts`). Workers Logs and traces are switched on in `wrangler.jsonc` with 100% sampling. `OBSERVABILITY.md` says where to look for each kind of problem.
- **Architecture**: `ARCHITECTURE.md` (the map and 15 rules) and `scripts/check-architecture.sh`, which CI runs. It fails with the rule, file and line, exits 2 (never passes) if a folder it needs is missing, and its top comment says what it cannot catch.
- **CI**: `.github/workflows/step-17.yml` (at the repo root, because GitHub only reads workflows there) runs the architecture check, the typecheck and the tests on every push that touches this step.

## The architecture check failing on purpose

I added `import { Client } from "pg";` to `src/tools/describe-schema.ts` without committing it, ran the check, and undid the edit. It printed:

```text
BROKEN RULE: R1 only src/db.ts imports the Postgres driver (type-only imports are fine)
    src/tools/describe-schema.ts:1:import { Client } from "pg";

The architecture check FAILED: 1 rule(s) broken. See ARCHITECTURE.md for what each rule protects.
exit 1
```

With a folder missing (`widgets/` moved away for a moment) it printed `ARCHITECTURE CHECK ERROR: the folder widgets is missing, so its rules cannot be checked.` and exited 2.

## Choices I made

<!-- One or two sentences each, in your words: which rules in ARCHITECTURE.md you would add or drop, why the evals read the snapshot and not the live server, why the log holds ids and never names. -->

## What I found while building it

- The first version of the check printed two false alarms: the words "company:" inside tool descriptions, and the generated `src/widgets/built.ts`. Rule R9 now reads each tool file only down to its output schema (an id in an answer is fine, an id in the input is not), and R13 allows the generated file. A check that cries wolf gets switched off, so I fixed the rules, not the code.
- Vitest can write a snapshot file from inside the Workers runtime only through `toMatchFileSnapshot`, so the tool snapshot uses that, and `npm run evals:snapshot` is just `vitest -u` on that one test.
- `tracing` from `cloudflare:workers` is used through a small wrapper (`inSpan`) that still runs the work if the runtime has no tracing, so a test or an older runtime never fails because of a span.
- The Anthropic key lives in a git-ignored `.env.evals`, not `.dev.vars`, because Wrangler hands everything in `.dev.vars` to the Worker.

## Deviations from the usual step setup

- `compatibility_date` stays at `2026-12-06`: the pinned workerd (wrangler 4.170.0) refuses anything later (same as steps 8 to 16).
- Step 17 runs on the **third Cloudflare account** (workers.dev subdomain `tryfrelancer23`), like step 16.
- The automatic evals were written but **not run** (no Anthropic key). The manual pass in `evals/MANUAL.md` is yours to fill in.

## Reflection

<!-- Three lines, in your own words: what I learned, what was hard and how I got past it, what I will learn next on my own. -->

what I learned: i learned more about testing and observing in mcp apps
what was hard and how I got past it: nothing was hard
what I will learn next on my own: i will learn more about deploy and test