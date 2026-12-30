import { env } from "cloudflare:workers";
import type { Identity } from "../identity";
import { tenantEnvelope } from "../tenant";
import type { ImportMessage } from "./message";
import { batchesOf, type QueuedRow } from "./rows";

// The producer side: puts an import's rows on the queue, 50 to a message, each message
// wrapped in the tenant envelope built from the VERIFIED identity (never from the file).
// sendBatch accepts up to 100 messages at a time, and an import has at most 40.
export async function enqueueImport(caller: Identity, importId: string, rows: QueuedRow[]): Promise<number> {
  const envelope = tenantEnvelope(caller);
  const messages = batchesOf(rows).map((batchRows, index) => ({
    body: { envelope, importId, batch: index + 1, rows: batchRows } satisfies ImportMessage,
    contentType: "json" as const,
  }));
  for (let i = 0; i < messages.length; i += 100) await env.ORDER_IMPORTS.sendBatch(messages.slice(i, i + 100));
  return messages.length;
}
