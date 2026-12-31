import { checkBackgroundPlan } from "../billing/usage";
import { forEnvelope } from "../db";
import { nudgeEvents } from "../events/queue";
import { logFailure } from "../log";
import { currentRole } from "../members";
import { createOrder } from "../sales/create-order";
import { importMessageSchema, type ImportMessage } from "./message";
import { checkRow } from "./rows";

// The queue consumer: the Worker's queue() handler (src/index.ts) calls these two.
//
// THREE RULES make it safe, because a queue delivers a message AT LEAST once, in any
// order, possibly after the person who started the import has left the company:
//
//  1. IDEMPOTENT. Every row's outcome is saved in import_rows, keyed by (company, import,
//     row number), in the SAME transaction as the order it created. A repeated or
//     concurrent delivery finds the row already recorded and skips it, so it can never
//     make a second order. An import's batches are handled one at a time (an advisory lock).
//  2. TENANT-SCOPED. The company and person come from the message's tenant envelope, never
//     from the CSV. The data is reached through forEnvelope, so row-level security applies,
//     and the import must belong to that company AND that person or nothing is written.
//  3. RE-CHECKED AUTHORITY. Just before it writes, the consumer reads the person's current
//     membership. If they were removed (or no longer have a role that may import orders),
//     the import is marked refused with a reason and nothing more is written.
//
// WHAT RETRIES: a thrown error (the database or Hyperdrive is unavailable, a timeout, a
// deadlock) retries the message with a growing delay, and after max_retries Cloudflare moves
// it to the dead-letter queue. WHAT DOES NOT: a bad row (an unknown product, a quantity of
// "abc") is not an error of the message; it is saved as a failed row with its reason and
// the rest of the batch goes on. A malformed message cannot be fixed by trying again, so
// it is dropped.

// Roles that may import orders: the same people who may call create_order.
const IMPORT_ROLES = new Set(["member", "admin"]);

export const RETRY_LIMIT_TEXT = "Gave up after repeated failures: the sales database could not be reached. These rows were not imported; import them again.";

// "applied" and "skipped" both ack the message; "refused" too (the import is over).
type Outcome = "applied" | "skipped" | "refused" | "dropped";

export async function applyImportMessage(message: ImportMessage): Promise<Outcome> {
  const { envelope, importId, rows } = message;
  const outcome = await forEnvelope(
    envelope,
    async (client) => {
      // One batch of an import at a time, so two deliveries of a message cannot both pass
      // the "already recorded?" check below. (Held until the end of the transaction.)
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`import:${envelope.orgId}:${importId}`]);

      // The import must exist for THIS company and have been started by THIS person.
      // Row-level security already hides other companies' rows; the user check stops a
      // forged message from one colleague from writing into another colleague's import.
      const found = await client.query<{ user_id: string; refused_reason: string | null }>(
        "SELECT user_id, refused_reason FROM imports WHERE org_id = $1 AND import_id = $2",
        [envelope.orgId, importId],
      );
      const imp = found.rows[0];
      if (!imp || imp.user_id !== envelope.userId) return "dropped" as const;
      if (imp.refused_reason) return "refused" as const;

      // Authority at run time: ask the sign-in database NOW, right before writing.
      const role = await currentRole(envelope.orgId, envelope.userId);
      if (!role || !IMPORT_ROLES.has(role)) {
        const reason = role
          ? "The person who started this import no longer has a role that may import orders, so the rest of it was not imported."
          : "The person who started this import is no longer a member of the company, so the rest of it was not imported.";
        await client.query("UPDATE imports SET refused_reason = $3 WHERE org_id = $1 AND import_id = $2", [envelope.orgId, importId, reason]);
        return "refused" as const;
      }

      const planError = await checkBackgroundPlan(envelope, client, "queued import");
      if (planError) {
        const reason = planError.content[0].type === "text" ? planError.content[0].text : "The company's plan no longer allows this import.";
        await client.query("UPDATE imports SET refused_reason = $3 WHERE org_id = $1 AND import_id = $2", [envelope.orgId, importId, reason]);
        return "refused" as const;
      }

      const recorded = await client.query<{ row_no: number }>(
        "SELECT row_no FROM import_rows WHERE org_id = $1 AND import_id = $2 AND row_no = ANY($3::int[])",
        [envelope.orgId, importId, rows.map((row) => row.row_no)],
      );
      const already = new Set(recorded.rows.map((row) => row.row_no));
      const todo = rows.filter((row) => !already.has(row.row_no));
      if (todo.length === 0) return "skipped" as const;

      for (const row of todo) {
        const checked = checkRow(row);
        if (!checked.ok) {
          await recordFailure(client, envelope.orgId, importId, row.row_no, checked.reason);
          continue;
        }
        const created = await createOrder(client, envelope.orgId, checked.order);
        if (!created.ok) {
          await recordFailure(client, envelope.orgId, importId, row.row_no, shortReason(created.problems));
          continue;
        }
        await client.query(
          "INSERT INTO import_rows (org_id, import_id, row_no, outcome, order_id) VALUES ($1, $2, $3, 'done', $4)",
          [envelope.orgId, importId, row.row_no, created.order.order_id],
        );
      }
      return "applied" as const;
    },
    { write: true },
  );
  // The batch has committed, and its orders' events with it: ask the queue to deliver them.
  if (outcome === "applied") await nudgeEvents(envelope);
  return outcome;
}

// createOrder's messages end with advice for a model about create_order ("Find the customer_id with
// list_orders ..."). For an import row only the first sentence matters.
function shortReason(problems: string[]): string {
  return problems.map((problem) => problem.split(/\.\s/)[0].replace(/\.$/, "") + ".").join(" ");
}

async function recordFailure(client: Parameters<Parameters<typeof forEnvelope>[1]>[0], orgId: string, importId: string, rowNo: number, reason: string) {
  await client.query(
    "INSERT INTO import_rows (org_id, import_id, row_no, outcome, reason) VALUES ($1, $2, $3, 'failed', $4) ON CONFLICT DO NOTHING",
    [orgId, importId, rowNo, reason.slice(0, 400)],
  );
}

// The dead-letter queue's messages are ones the main consumer gave up on. Their rows were
// never recorded, so the import would wait for them forever. Record each as failed (with
// ON CONFLICT DO NOTHING, so a row that was recorded after all is left alone), and the
// import finishes. No order is created here, so no membership check is needed.
export async function failDeadLetter(message: ImportMessage): Promise<void> {
  const { envelope, importId, rows } = message;
  await forEnvelope(
    envelope,
    async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`import:${envelope.orgId}:${importId}`]);
      const found = await client.query<{ user_id: string }>("SELECT user_id FROM imports WHERE org_id = $1 AND import_id = $2", [envelope.orgId, importId]);
      if (!found.rows[0] || found.rows[0].user_id !== envelope.userId) return;
      for (const row of rows) await recordFailure(client, envelope.orgId, importId, row.row_no, RETRY_LIMIT_TEXT);
    },
    { write: true },
  );
}

// Seconds to wait before a failed message is delivered again: 10, 20, 40 ... up to 5 minutes.
export function retryDelay(attempts: number): number {
  return Math.min(300, 10 * 2 ** Math.max(0, attempts - 1));
}

type Handler = (message: ImportMessage) => Promise<unknown>;

async function eachMessage(batch: MessageBatch<unknown>, handle: Handler, what: string): Promise<void> {
  // One message at a time, each in its own transaction: one failing message must not undo or
  // delay the others in the batch, and each is acknowledged or retried on its own.
  for (const message of batch.messages) {
    const parsed = importMessageSchema.safeParse(message.body);
    if (!parsed.success) {
      // Retrying cannot fix a message that is the wrong shape. Say so (no content) and drop it.
      logFailure(`queue: dropped a malformed ${what} message`, new Error("invalid message"));
      message.ack();
      continue;
    }
    try {
      await handle(parsed.data);
      message.ack();
    } catch (error) {
      logFailure(`queue: ${what} message failed, will retry`, error);
      message.retry({ delaySeconds: retryDelay(message.attempts) });
    }
  }
}

export const handleImportBatch = (batch: MessageBatch<unknown>) => eachMessage(batch, applyImportMessage, "import");
export const handleDeadLetterBatch = (batch: MessageBatch<unknown>) => eachMessage(batch, failDeadLetter, "dead-letter");
