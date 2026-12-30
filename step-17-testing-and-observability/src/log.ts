import { currentTraceId } from "./observability";

// What is safe to write to the logs about a failure, and the one function that writes it.
//
// A Postgres error can carry the row involved (the "detail" of a constraint violation
// reads "Failing row contains (...)" or "Key (email)=(...) already exists"), the
// statement's values, and the connection address. A D1 error can carry the statement
// too. None of that may reach the logs, which many people can read and which outlive the
// data. So only the KIND of failure is kept: its code, and the names of the constraint
// and table. A failure with no code (a dropped connection, a timeout) has a message with
// no data in it, so that one is kept to say what happened.
//
// Nothing outside this file passes a raw error to console: test/architecture.test.ts
// fails if a tool or query module logs at all.

export function describeDatabaseError(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  const e = error as Error & { code?: string; constraint?: string; table?: string; schema?: string; routine?: string };
  const parts: string[] = [e.name];
  if (e.code) parts.push(`code=${e.code}`);
  if (e.constraint) parts.push(`constraint=${e.constraint}`);
  if (e.table) parts.push(`table=${e.schema ? `${e.schema}.` : ""}${e.table}`);
  if (e.routine) parts.push(`routine=${e.routine}`);
  if (!e.code) parts.push(e.message.slice(0, 200));
  return parts.join(" ");
}

// Logs that something failed, with the safe description of why.
export function logFailure(what: string, error: unknown): void {
  console.error(`${what}:`, describeDatabaseError(error));
}

export interface ToolCallLog {
  org: string;
  user: string;
  tool: string;
  outcome: string;
  // The kind of failure, never its message: "denied", "limited", "tool_error", "pending" is not a failure.
  errorType?: string;
  durationMs: number;
  requestId: string;
}

// One JSON line per tool call. Workers Logs stores it as fields you can filter and count
// ("tool = approve_report AND outcome = denied"). org and user are ids, never names or emails, and
// nothing the person typed or got back is in it. traceId ties the line to its trace.
export function logToolCall(entry: ToolCallLog): void {
  const traceId = currentTraceId();
  console.log(JSON.stringify({ event: "tool_call", ...entry, ...(traceId ? { traceId } : {}) }));
}
