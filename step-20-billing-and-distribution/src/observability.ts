import * as workers from "cloudflare:workers";

// SPANS (timed steps of a trace) around the calls that leave the Worker: Neon, queues and Workflows.
// They are read in the Cloudflare dashboard (OBSERVABILITY.md says where). A span's attributes are
// short labels (a tool name, a queue name), never a secret or anything a person typed.
// The structured log line for each tool call is in log.ts, the one file that writes logs.

// Spans, with a fall-back. `tracing` (cloudflare:workers) exists on current Workers runtimes; if it is
// ever missing (an older local runtime, a test), the work still runs, just without a span.
interface SpanLike {
  setAttribute(key: string, value: string | number | boolean): unknown;
  recordException(error: unknown): void;
}
type Tracing = { enterSpan<T>(name: string, run: (span: SpanLike) => T): T; getActiveSpan(): { spanContext(): { traceId: string } } | undefined };
const tracing = (workers as unknown as { tracing?: Tracing }).tracing;

// Runs `run` inside a span called `name` (for example "neon.transaction"), with short, non-private
// attributes. The span ends when the work does, and an error is recorded on it and rethrown.
export function inSpan<T>(name: string, attributes: Record<string, string | number | boolean>, run: () => Promise<T>): Promise<T> {
  if (!tracing) return run();
  return tracing.enterSpan(name, async (span) => {
    for (const [key, value] of Object.entries(attributes)) span.setAttribute(key, value);
    try {
      return await run();
    } catch (error) {
      span.recordException(error);
      throw error;
    }
  });
}

// The id that ties this request's log lines to its trace in the dashboard.
export function currentTraceId(): string | undefined {
  try {
    const id = tracing?.getActiveSpan()?.spanContext().traceId;
    return id && !/^0+$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}
