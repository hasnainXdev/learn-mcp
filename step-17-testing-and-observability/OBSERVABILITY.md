# Observability: where to look when something breaks

All of it is in the Cloudflare dashboard, under **Workers & Pages → learn-mcp-step-17 → Observability** (the same Worker name in whichever account the step is deployed). It is switched on in `wrangler.jsonc` (`observability`), with 100% sampling because the traffic is small.

## What the server writes

**One JSON log line per tool call** (`src/log.ts`, `logToolCall`), written by the gate (`src/security/guard.ts`):

```json
{"event":"tool_call","org":"<company id>","user":"<user id>","tool":"approve_report","outcome":"pending","durationMs":12,"requestId":"…","traceId":"…"}
```

- `outcome` is `ok`, `pending` (a destructive tool asked for confirmation), `error`, `denied` (a 403), `limited` (rate limit) or `failed` (the tool threw). `errorType` says which kind of failure.
- The company and person are **ids**. No name, email, argument, result, token or secret is ever in a line. `test/observability.test.ts` fails if one appears.
- Failures elsewhere are one line each from `logFailure`: the kind of failure and the table or constraint, never a row.

**Spans** (`src/observability.ts`): `tool <name>` around each call, with `neon.transaction` (which database binding, read or write), `queue.send` and `workflow.create` / `workflow.sendEvent` / `workflow.terminate` inside it. Cloudflare adds its own spans for fetch, KV, D1 and Durable Object calls. The `traceId` in a log line is the trace in the dashboard.

## Where to look

| The client says | Look here |
| --- | --- |
| "A tool failed" | **Logs**, filter `tool = <name>` and `outcome != ok`. `errorType` tells you which kind. Then open its `traceId` in **Traces** to see which step was slow or failed |
| "It is slow" | **Traces**: a `tool <name>` span with a long `neon.transaction` child means the database (or Hyperdrive); a long `queue.send` or `workflow.create` means that service |
| "I was refused" | Logs with `outcome = denied` (role) or `limited` (rate limit); admins can also read `list_audit_log` in the chat |
| "Someone did something they should not have" | `list_audit_log` (who, which tool, when, how it ended) and the logs for the same `requestId` |
| "An import / report / webhook did not happen" | Logs for `queue:` and `workflow:` lines (the consumers log failures), the Queues dashboard for the dead-letter queue, the Workflows dashboard for the run |
| "Is the server up, how much traffic?" | **Metrics**: requests, errors, CPU time and duration for the Worker |

## Exercise

Open Claude, ask a few things, then in the dashboard: find your calls by `user`, open one trace and name its slowest child span, filter the logs for `outcome = denied` after asking a member to use an admin tool, and read the Worker's error rate in Metrics.
