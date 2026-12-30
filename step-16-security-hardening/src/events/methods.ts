import { type McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db";
import { getIdentity } from "../identity";
import { logFailure } from "../log";
import { currentRole } from "../members";
import { currentCursor, eventsAfter } from "./store";
import { decodeCursor, encodeCursor, EVENT_TYPES, eventNameSchema } from "./types";
import { callbackProblem, SECRET_PATTERN, sealSecret, verifyEndpoint } from "./webhook";

// The Events extension's methods: events/list, events/poll, events/subscribe and events/unsubscribe.
// (events/stream, the push mode, needs a connection held open for as long as a client listens: a
// stateless Worker does not offer it, so every event type lists only poll and webhook.)
//
// The company and person come from the verified token, never from the request. A client names an
// event type and, for a webhook, an address; nothing else.

// The extension's own error codes (ext-events, "Errors").
const NOT_FOUND = -32023;
const FORBIDDEN = -32024;
const RESOURCE_EXHAUSTED = -32025;
const CALLBACK_ENDPOINT_ERROR = -32027;

const MAX_SUBSCRIPTIONS_PER_PERSON = 5;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const POLL_LIMIT = 50;
const NEXT_POLL_MS = 5000;

const base = z.object({
  name: z.string().max(100),
  arguments: z.record(z.string(), z.unknown()).optional(),
  cursor: z.string().max(40).nullable().optional(),
  maxAgeMs: z.number().int().min(0).max(30 * 24 * 60 * 60 * 1000).optional(),
});
const pollParams = base.extend({ maxEvents: z.number().int().min(1).max(POLL_LIMIT).optional() }).loose();
const subscribeParams = base
  .extend({
    delivery: z.object({ mode: z.literal("webhook"), url: z.string().max(500), secret: z.string().max(200) }),
    ttlMs: z.number().int().min(1).nullable().optional(),
  })
  .loose();
const unsubscribeParams = z.object({ name: z.string().max(100), arguments: z.record(z.string(), z.unknown()).optional(), delivery: z.object({ url: z.string().max(500) }) }).loose();
const listParams = z.object({}).loose();

const bad = (message: string) => new ProtocolError(ProtocolErrorCode.InvalidParams, message);

// An event type name this server offers, or NOT_FOUND. Both event types take no arguments.
function eventName(name: string, args: Record<string, unknown> | undefined) {
  const parsed = eventNameSchema.safeParse(name);
  if (!parsed.success) throw new ProtocolError(NOT_FOUND, "Unknown event type.", { kind: "event" });
  if (args && Object.keys(args).length > 0) throw bad("This event type takes no arguments.");
  return parsed.data;
}

async function guarded<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    logFailure(`events: could not ${what}`, error);
    throw new ProtocolError(ProtocolErrorCode.InternalError, `Could not ${what}: the sales database is temporarily unavailable. Try again in a moment.`);
  }
}

// Stable for (company, person, address, event): subscribing again refreshes the same subscription.
async function subscriptionId(orgId: string, userId: string, name: string, url: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([orgId, userId, name, url])));
  return [...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function registerEventMethods(server: McpServer): void {
  server.server.setRequestHandler("events/list", { params: listParams }, () => ({ events: EVENT_TYPES }));

  server.server.setRequestHandler("events/poll", { params: pollParams }, (params, ctx) =>
    guarded("read the events", async () => {
      const caller = getIdentity(ctx);
      const name = eventName(params.name, params.arguments);
      // No cursor means "start from now": nothing is replayed, and the client gets the position to resume from.
      if (params.cursor === undefined || params.cursor === null) {
        return { events: [], cursor: await currentCursor(ctx, caller), truncated: false, hasMore: false, nextPollMs: NEXT_POLL_MS };
      }
      const after = decodeCursor(params.cursor);
      if (after === undefined) throw bad("The cursor is not one this server gave out.");
      const page = await eventsAfter(ctx, caller, after, { name, limit: params.maxEvents ?? POLL_LIMIT, maxAgeMs: params.maxAgeMs });
      const last = page.events.at(-1)?.cursor;
      // The cursor moves past the events returned; with none, it stays where the client was.
      return { events: page.events.map(({ cursor: _unused, ...event }) => event), cursor: last ?? encodeCursor(after), truncated: false, hasMore: page.hasMore, nextPollMs: page.hasMore ? 0 : NEXT_POLL_MS };
    }),
  );

  server.server.setRequestHandler("events/subscribe", { params: subscribeParams }, (params, ctx) =>
    guarded("subscribe", async () => {
      const caller = getIdentity(ctx);
      const name = eventName(params.name, params.arguments);
      const { url, secret } = params.delivery;
      const problem = callbackProblem(url);
      if (problem) throw bad(problem);
      if (!SECRET_PATTERN.test(secret)) throw bad("The secret must be whsec_ followed by the base64 of 24 to 64 random bytes.");

      // Authorization at subscribe time: the person must be a member of the company right now.
      if ((await currentRole(caller.orgId, caller.userId)) === undefined) throw new ProtocolError(FORBIDDEN, "You are not a member of this company.");

      const subId = await subscriptionId(caller.orgId, caller.userId, name, url);
      const ttl = Math.min(params.ttlMs ?? DEFAULT_TTL_MS, MAX_TTL_MS);
      const count = await forTenant(ctx, async (client) => (await client.query<{ n: number }>("SELECT count(*)::int AS n FROM event_subscriptions WHERE org_id = $1 AND user_id = $2 AND sub_id <> $3 AND expires_at > now()", [caller.orgId, caller.userId, subId])).rows[0].n);
      if (count >= MAX_SUBSCRIPTIONS_PER_PERSON) throw new ProtocolError(RESOURCE_EXHAUSTED, "Too many subscriptions.", { limit: "subscriptions per person", max: MAX_SUBSCRIPTIONS_PER_PERSON });

      // The endpoint must prove it is the subscriber's before anything is saved or sent to it.
      const failure = await verifyEndpoint(url, secret);
      if (failure) throw new ProtocolError(CALLBACK_ENDPOINT_ERROR, "The callback endpoint failed verification.", { reason: failure });

      const sealed = await sealSecret(secret);
      const refreshBefore = await forTenant(
        ctx,
        async (client) =>
          (
            await client.query<{ expires_at: string }>(
              `INSERT INTO event_subscriptions (org_id, sub_id, user_id, name, url, secret_enc, expires_at)
               VALUES ($1, $2, $3, $4, $5, $6, now() + ($7::bigint * interval '1 millisecond'))
               ON CONFLICT (org_id, sub_id) DO UPDATE SET secret_enc = EXCLUDED.secret_enc, expires_at = EXCLUDED.expires_at, updated_at = now()
               RETURNING to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires_at`,
              [caller.orgId, subId, caller.userId, name, url, sealed, ttl],
            )
          ).rows[0].expires_at,
        { write: true },
      );
      return { id: subId, refreshBefore, cursor: await currentCursor(ctx, caller), truncated: false, deliveryStatus: { active: true, lastError: null } };
    }),
  );

  server.server.setRequestHandler("events/unsubscribe", { params: unsubscribeParams }, (params, ctx) =>
    guarded("unsubscribe", async () => {
      const caller = getIdentity(ctx);
      const name = eventName(params.name, params.arguments);
      const subId = await subscriptionId(caller.orgId, caller.userId, name, params.delivery.url);
      // Only the person's own subscription can be removed: the id is made from THEIR id.
      const removed = await forTenant(ctx, async (client) => (await client.query("DELETE FROM event_subscriptions WHERE org_id = $1 AND sub_id = $2 AND user_id = $3", [caller.orgId, subId, caller.userId])).rowCount ?? 0, { write: true });
      if (removed === 0) throw new ProtocolError(NOT_FOUND, "No such subscription.", { kind: "subscription" });
      return {};
    }),
  );
}
