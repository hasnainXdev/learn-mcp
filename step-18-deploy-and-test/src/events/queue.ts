import { env } from "cloudflare:workers";
import { z } from "zod";
import { forEnvelope } from "../db";
import { logFailure } from "../log";
import { currentRole } from "../members";
import type { TenantEnvelope } from "../tenant";
import { encodeCursor } from "./types";
import { openSecret, postSigned, type Failure } from "./webhook";
import { inSpan } from "../observability";

// Delivering events to webhooks, off to the side of the tool call.
//
// THE OUTBOX HAS THE EVENT, THE QUEUE ONLY NUDGES. Creating an order saves the event and its
// delivery rows in the order's own transaction (src/events/emit.ts). Afterwards the tool sends one
// small message, "deliver for this company", to the EVENTS queue and returns: a slow or dead webhook
// can never hold up create_order. If that message is lost, nothing is lost with it: the deliveries
// are still pending in the database, and the next nudge for the company sends them.
//
// The consumer is at-least-once, so a webhook may be called twice for one event. Every call carries
// webhook-id = the event id, so a receiver can drop a copy it has already handled, and the database
// only moves a delivery from "pending" once.

const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const nudgeSchema = z.object({
  envelope: z.object({ orgId: id, userId: id, requestId: z.string().min(1).max(100) }),
  kind: z.literal("deliver"),
});

export const MAX_ATTEMPTS = 5;
// Seconds before the queue delivers a message again after a failure: 10, 20, 40 ... up to 5 minutes.
const retryDelay = (attempts: number) => Math.min(300, 10 * 2 ** Math.max(0, attempts - 1));
const BATCH = 20;

// Called after the transaction that made the event has committed. Never throws: an order that was
// saved must not fail because the queue was busy.
export async function nudgeEvents(envelope: TenantEnvelope): Promise<void> {
  try {
    await inSpan("queue.send", { "queue.binding": "EVENTS" }, () => env.EVENTS.send({ envelope, kind: "deliver" }));
  } catch (error) {
    logFailure("events: could not nudge delivery (the events stay pending)", error);
  }
}

interface Pending {
  seq: string;
  sub_id: string;
  attempts: number;
  event_id: string;
  name: string;
  data: Record<string, unknown>;
  created_at: string;
  user_id: string;
  url: string;
  secret_enc: string;
  expired: boolean;
}

export type DeliverOutcome = { delivered: number; failed: number; stillPending: number };

// Sends this company's pending webhook deliveries. Safe to run twice at once or again later.
export async function deliverPending(envelope: TenantEnvelope): Promise<DeliverOutcome> {
  // 1. What is waiting (a short transaction; no network call is made inside it).
  const pending = await forEnvelope(
    envelope,
    async (client) =>
      (
        await client.query<Pending>(
          `SELECT d.seq::text AS seq, d.sub_id, d.attempts, e.event_id, e.name, e.data,
                  to_char(e.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at,
                  s.user_id, s.url, s.secret_enc, (s.expires_at <= now()) AS expired
             FROM event_deliveries d
             JOIN event_outbox e ON e.org_id = d.org_id AND e.seq = d.seq
             JOIN event_subscriptions s ON s.org_id = d.org_id AND s.sub_id = d.sub_id
            WHERE d.org_id = $1 AND d.status = 'pending'
            ORDER BY d.seq LIMIT ${BATCH}`,
          [envelope.orgId],
        )
      ).rows,
    { write: false },
  );

  // 2. Call each webhook. Authority at delivery time: the subscriber must STILL be a member of the
  //    company right now. A subscriber who was removed gets nothing, and their subscription is deleted.
  const results: { seq: string; sub_id: string; error?: Failure | "expired" | "revoked" }[] = [];
  const revoked = new Set<string>();
  const roles = new Map<string, boolean>();
  for (const row of pending) {
    if (row.expired) {
      results.push({ seq: row.seq, sub_id: row.sub_id, error: "expired" });
      continue;
    }
    if (!roles.has(row.user_id)) roles.set(row.user_id, (await currentRole(envelope.orgId, row.user_id)) !== undefined);
    if (!roles.get(row.user_id)) {
      revoked.add(row.sub_id);
      results.push({ seq: row.seq, sub_id: row.sub_id, error: "revoked" });
      continue;
    }
    const body = JSON.stringify({ eventId: row.event_id, name: row.name, timestamp: row.created_at, data: row.data, cursor: encodeCursor(row.seq) });
    const sent = await postSigned(row.url, row.event_id, body, await openSecret(row.secret_enc));
    results.push(sent.ok ? { seq: row.seq, sub_id: row.sub_id } : { seq: row.seq, sub_id: row.sub_id, error: sent.reason });
  }

  // 3. Write down what happened. Each update only touches a delivery that is still pending.
  const tally: DeliverOutcome = { delivered: 0, failed: 0, stillPending: 0 };
  await forEnvelope(
    envelope,
    async (client) => {
      for (const sub of revoked) await client.query("DELETE FROM event_subscriptions WHERE org_id = $1 AND sub_id = $2", [envelope.orgId, sub]);
      for (const r of results) {
        if (revoked.has(r.sub_id)) continue; // the delete above removed its deliveries too
        if (!r.error) {
          await client.query("UPDATE event_deliveries SET status = 'delivered', attempts = attempts + 1, last_error = NULL, delivered_at = now(), updated_at = now() WHERE org_id = $1 AND seq = $2::bigint AND sub_id = $3 AND status = 'pending'", [envelope.orgId, r.seq, r.sub_id]);
          tally.delivered++;
          continue;
        }
        // An expired subscription is over: give up now. Any other failure is tried again until MAX_ATTEMPTS.
        const giveUp = r.error === "expired";
        const done = await client.query<{ status: string }>(
          `UPDATE event_deliveries SET attempts = attempts + 1, last_error = $4, updated_at = now(),
                  status = CASE WHEN $5::boolean OR attempts + 1 >= ${MAX_ATTEMPTS} THEN 'failed' ELSE 'pending' END
            WHERE org_id = $1 AND seq = $2::bigint AND sub_id = $3 AND status = 'pending' RETURNING status`,
          [envelope.orgId, r.seq, r.sub_id, r.error, giveUp],
        );
        if (done.rows[0]?.status === "pending") tally.stillPending++;
        else tally.failed++;
      }
    },
    { write: true },
  );
  return tally;
}

// The dead-letter queue: messages the main consumer gave up on. Their deliveries are marked failed so
// nothing waits forever.
export async function failPending(envelope: TenantEnvelope): Promise<void> {
  await forEnvelope(
    envelope,
    (client) => client.query("UPDATE event_deliveries SET status = 'failed', last_error = 'gave up after repeated failures', updated_at = now() WHERE org_id = $1 AND status = 'pending'", [envelope.orgId]),
    { write: true },
  );
}

export async function handleEventBatch(batch: MessageBatch<unknown>): Promise<void> {
  const dead = batch.queue.endsWith("-dlq");
  for (const message of batch.messages) {
    const parsed = nudgeSchema.safeParse(message.body);
    if (!parsed.success) {
      logFailure("events queue: dropped a malformed message", new Error("invalid message"));
      message.ack();
      continue;
    }
    try {
      if (dead) {
        await failPending(parsed.data.envelope);
      } else {
        const outcome = await deliverPending(parsed.data.envelope);
        // Something failed and will be tried again: ask the queue to deliver this message again later.
        if (outcome.stillPending > 0) {
          message.retry({ delaySeconds: retryDelay(message.attempts) });
          continue;
        }
      }
      message.ack();
    } catch (error) {
      logFailure("events queue: delivery failed, will retry", error);
      message.retry({ delaySeconds: retryDelay(message.attempts) });
    }
  }
}
