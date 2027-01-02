# Observability: logs, traces and audit

- **Structured logs.** `src/log.ts` is the only place that writes to the console. Tool calls emit one JSON line with `event: "tool_call"`, `org`, `user`, `tool`, `outcome`, `durationMs`, `requestId` and `errorType` when present. Secrets, tokens, connection strings and row contents are never logged.
- **Traces.** `src/observability.ts` wraps tool and database work in spans (`tool <name>` with `tool.name`, `tenant.org`, `tenant.user`, `tenant.role`).
- **Cloudflare observability.** Enabled in `wrangler.jsonc` with invocation logs, traces and head sampling rate 1, query strings redacted.
- **Business audit trail.** `src/security/audit.ts` writes one row per tool call to `audit_log` under forced RLS (`org_id`, `user_id`, `tool`, `outcome`, `request_id`, `created_at`). Managers can read their company's log with `list_audit_log`.
- **Outcomes:** `ok`, `pending` (confirmation required), `denied`, `error`, `failed`.

To inspect locally, run `npm run dev` and watch the Worker log stream; to inspect in production, use the Cloudflare dashboard's Workers Logs and Traces for `learn-mcp-step-21` and query `audit_log` as a manager.
