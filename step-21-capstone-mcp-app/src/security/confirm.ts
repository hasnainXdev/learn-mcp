import { env } from "cloudflare:workers";
import {
  acceptedContent,
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  type CallToolResult,
  type InputRequiredResult,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { getIdentity, type HasAuthInfo } from "../identity";
import { toolError } from "../tool-errors";

// CONFIRMING AN IRREVERSIBLE OR COSTLY ACTION before it runs.
//
// The model can be steered by text in a record, so "ask the model to check with the user" is
// not a control. The server itself refuses to act until a person has confirmed, in one of two ways:
//
//  1. ELICITATION (clients that speak the 2026-07-28 protocol and declare elicitation):
//     the first call returns input_required with a form that says exactly what will happen and
//     asks the person to TYPE a word (the address, the row count, "PUBLISH"). The client shows
//     the form and retries with the answer and the server's requestState.
//  2. TWO CALLS (every other client, which today includes most chats): the first call returns a
//     summary and a sealed confirmation_token; the action runs only when the same call is made
//     again with that token.
//
// The server is stateless, so what it must remember between the two rounds travels through the
// client, which can read it and change it. So it is SEALED: an HMAC (key: the CONFIRMATION_KEY
// Wrangler secret) over the payload, with an expiry, and a binding to the company and person
// who started the call. The SDK's createRequestStateCodec does the sealing, the expiry and the
// constant-time check. What it binds is only what we hand it, so the tool name and the
// arguments are sealed into the payload here and compared again in requireConfirmation().

const TTL_SECONDS = 300;
export const CONFIRMATION_TOKEN_MAX = 1500;

// What is sealed: which tool, and a digest of the arguments it was asked to run with.
interface Sealed {
  tool: string;
  args: string;
  // A random id for this confirmation, so an action can be made single-use (see Gate.once).
  n?: string;
}

// The key must be a real secret. A short or missing one makes the confirmations forgeable, so
// the server refuses to run them at all (the tool call fails closed, with an error).
function checkedKey(value: string | undefined): string {
  if (!value || value.length < 32) {
    throw new Error("CONFIRMATION_KEY is missing or shorter than 32 characters. Set it with: openssl rand -base64 32 | npx wrangler secret put CONFIRMATION_KEY");
  }
  return value;
}

// What the seal is bound to: the company, the person and the kind of request. A confirmation
// started by one person is refused when anyone else sends it, even in the same company.
// `purpose` keeps the two kinds of seal apart: a requestState cannot be passed off as a
// confirmation_token, nor the other way round.
function binding(purpose: "elicitation" | "token") {
  return (ctx: ServerContext): string => {
    const caller = getIdentity(ctx as HasAuthInfo);
    return [purpose, caller.orgId, caller.userId, ctx.mcpReq.method].join("\u0000");
  };
}

// A new codec per call is cheap (it only imports the key) and keeps the key out of module state.
export function elicitationCodec(): RequestStateCodec<Sealed> {
  return createRequestStateCodec<Sealed>({ key: checkedKey((env as unknown as { CONFIRMATION_KEY?: string }).CONFIRMATION_KEY), ttlSeconds: TTL_SECONDS, bind: binding("elicitation") });
}
function tokenCodec(): RequestStateCodec<Sealed> {
  return createRequestStateCodec<Sealed>({ key: checkedKey((env as unknown as { CONFIRMATION_KEY?: string }).CONFIRMATION_KEY), ttlSeconds: TTL_SECONDS, bind: binding("token") });
}

// A fixed-order JSON of the arguments, so the same arguments always give the same digest.
// confirmation_token is left out: it is the proof, not part of the request it proves.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([key, v]) => key !== "confirmation_token" && v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
async function digestOf(args: unknown): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(args)));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Does this request come from a client that can answer a form? Only the 2026-07-28 protocol
// carries the client's capabilities with every request, and only then is input_required
// something the client understands; any other client gets the two-call route.
export function clientCanElicit(ctx: ServerContext): boolean {
  const caps = (ctx.mcpReq.envelope as Record<string, unknown> | undefined)?.[CLIENT_CAPABILITIES_META_KEY] as { elicitation?: unknown } | undefined;
  return caps?.elicitation !== undefined;
}

// The fields every confirming tool adds to its input and output. Spread them into the tool's schemas.
export const confirmationInput = {
  confirmation_token: z
    .string()
    .max(CONFIRMATION_TOKEN_MAX)
    .optional()
    .describe("Leave this out the first time. If the first call answers with confirmation_required, show its summary to the user, and only after the user says yes call again with the same arguments plus the confirmation_token it gave."),
};
export const confirmationOutput = {
  confirmation_required: z.literal(true).optional().describe("Present when nothing was done yet: the user must confirm first."),
  confirmation_token: z.string().optional().describe("Send this back with the same arguments once the user has confirmed."),
  summary: z.string().optional().describe("What will happen if the user confirms."),
  expires_in_seconds: z.number().optional(),
};

export interface Confirmation {
  tool: string;
  // Exactly what will happen, in plain words, shown to the person.
  summary: string;
  // What the person types to confirm on a client with forms (an address, a count, a word).
  word: string;
}

// `once` is an id that belongs to this one confirmation (a UUID). An action that creates a record
// can use it as the record's id, so replaying the same confirmation collides with the first use
// and is refused: the seal alone stays valid until it expires.
export type Gate = { ok: true; once: string } | { ok: false; reply: CallToolResult | InputRequiredResult };

const refused = (tool: string) =>
  ({ ok: false, reply: toolError(`The confirmation is missing, was changed, has expired or belongs to someone else, so nothing was done. Call ${tool} again without confirmation_token to start the confirmation again.`) }) as const;

const normal = (text: string) => text.trim().toLowerCase();

// Runs before the action. `args` are the tool's validated arguments (with confirmation_token if sent).
export async function requireConfirmation(args: { confirmation_token?: string }, ctx: ServerContext, what: Confirmation): Promise<Gate> {
  const digest = await digestOf(args);

  // Route 2, second call: the sealed token from the first call.
  if (args.confirmation_token !== undefined) {
    try {
      const sealed = await tokenCodec().verify(args.confirmation_token, ctx);
      if (sealed.tool === what.tool && sealed.args === digest) return { ok: true, once: await idFromToken(args.confirmation_token) };
    } catch {
      // Bad MAC, expired, wrong person or company, malformed: the codec says only which, and all mean no.
    }
    return refused(what.tool);
  }

  // Route 1: a client that can answer a form.
  if (clientCanElicit(ctx)) {
    const sealed = ctx.mcpReq.requestState<Sealed>();
    if (sealed !== undefined) {
      // Already verified by the SDK (the verify hook in createServer). Here we check it is for THIS call.
      if (sealed.tool !== what.tool || sealed.args !== digest) return refused(what.tool);
      const answer = acceptedContent(ctx.mcpReq.inputResponses, "confirm");
      const typed = typeof answer?.typed === "string" ? answer.typed : undefined;
      if (typed === undefined) return { ok: false, reply: toolError("You did not confirm, so nothing was done.") };
      if (normal(typed) !== normal(what.word)) return { ok: false, reply: toolError(`What was typed did not match "${what.word}", so nothing was done.`) };
      return { ok: true, once: sealed.n ?? crypto.randomUUID() };
    }
    return {
      ok: false,
      reply: inputRequired({
        inputRequests: {
          confirm: inputRequired.elicit({
            message: `${what.summary}\n\nThis cannot be undone by this server. To go ahead, type: ${what.word}`,
            requestedSchema: {
              type: "object",
              properties: { typed: { type: "string", title: `Type "${what.word}" to confirm`, maxLength: 320 } },
              required: ["typed"],
            },
          }),
        },
        requestState: await elicitationCodec().mint({ tool: what.tool, args: digest, n: crypto.randomUUID() }, ctx),
      }),
    };
  }

  // Route 2, first call: say what would happen and hand back a sealed token.
  const token = await tokenCodec().mint({ tool: what.tool, args: digest, n: crypto.randomUUID() }, ctx);
  return {
    ok: false,
    reply: {
      content: [
        {
          type: "text",
          text: `Confirmation needed, nothing has been done yet. ${what.summary}\n\nShow this to the user and ask whether to go ahead. Only if the user says yes, call ${what.tool} again with exactly the same arguments plus confirmation_token set to the value below (it is for this exact call only, lasts ${TTL_SECONDS / 60} minutes, and only works for the person who asked).\n\nconfirmation_token: ${token}`,
        },
      ],
      structuredContent: { confirmation_required: true, confirmation_token: token, summary: what.summary, expires_in_seconds: TTL_SECONDS },
    },
  };
}

// A UUID made from a confirmation_token (see Gate.once).
async function idFromToken(token: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`confirmation-use:${token}`)));
  const hex = [...bytes.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
