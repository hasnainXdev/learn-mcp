# Evals

`npm run evals` checks that a real model picks the right tool for 30 realistic requests (`prompts.json`), using the exact tool definitions a client is shown (`tools.json`, kept in step with the server by `test/tool-definitions.test.ts`).

**Part 1, the choice eval** sends each prompt and the tool definitions to the Claude API and checks the tool the model chooses. Nothing is run. It needs `ANTHROPIC_API_KEY` in a git-ignored `.env.evals` file (not `.dev.vars`: the Worker is handed everything in `.dev.vars`). A run costs a few cents.

**Part 2, the connector run** (optional) attaches the deployed server through the Claude API's MCP connector and runs the read-only prompts for real. It needs an access token for a test user, in `.env.evals` as `EVAL_MCP_TOKEN`. To get one: run `npx @modelcontextprotocol/inspector`, connect to your server's `/mcp` URL, sign in, and copy the access token from the Inspector's auth panel. It lasts about an hour. Only read-only tools are enabled, and the connector returns no widgets.

```text
ANTHROPIC_API_KEY=sk-ant-...
EVAL_MODEL=claude-sonnet-5-5          (optional)
EVAL_MCP_TOKEN=...                    (optional, part 2)
```

Results go to `RESULTS.md`. When a tool's description or schema changes on purpose: `npm run evals:snapshot` (updates `tools.json`), then `npm run evals`, and commit both.
