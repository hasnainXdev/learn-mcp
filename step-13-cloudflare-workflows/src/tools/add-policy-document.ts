import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, withDatabaseErrors } from "../db";
import { embed } from "../embeddings";
import { replaceDocument, textsToEmbed } from "../search/policies";
import { MAX_DOCUMENT_CHARS, MAX_PASSAGE_CHARS, MAX_PASSAGES, splitPolicyDocument } from "../search/split";
import { forbidden, toolError } from "../tool-errors";
import { checkWriteLimit } from "../state/user-object";

const inputSchema = z
  .object({
    document_id: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "document_id is a short lowercase name such as 'discounts' or 'returns-2026': letters, digits and '-', at most 64 characters.")
      .describe("A short lowercase id for the document, for example 'discounts'. Using an id that exists replaces that document."),
    title: z.string().trim().min(1, "title is required.").max(120, "title is too long. 120 characters at most.").describe("The document's title, for example 'Discount policy'."),
    text: z
      .string()
      .min(1, "text is empty. Give the document as numbered rules.")
      .max(MAX_DOCUMENT_CHARS, `text is too large. A document may be at most ${MAX_DOCUMENT_CHARS} characters. Split it into several documents.`)
      .describe("The document as numbered rules, one per line or paragraph: '1. First rule', '2. Second rule'. Each numbered rule becomes one searchable passage."),
  })
  .strict();

const outputSchema = z.object({
  saved: z.literal(true),
  document_id: z.string(),
  replaced: z.boolean().describe("True when a document with this id already existed and was replaced."),
  passages: z.number().describe("How many rules were stored."),
});

export function registerAddPolicyDocumentTool(server: McpServer): void {
  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a sales policy document",
      description: `Store a written sales policy for the signed-in user's company so that search_sales_policy can find it: discounts, returns, credit terms and so on. Give it as numbered rules ("1. ...", "2. ..."); each numbered rule becomes one searchable passage that is cited by its line number. Only company admins may use it: a member gets a Forbidden (403) error and should ask an admin.

If a document with the same document_id already exists it is REPLACED, completely, in one step, so use it only when the user asked to load or update that document, and say which one you replaced. Text longer than ${MAX_DOCUMENT_CHARS} characters, more than ${MAX_PASSAGES} rules, or a rule longer than ${MAX_PASSAGE_CHARS} characters is refused. Loading the same text again gives the same result.`,
      inputSchema,
      outputSchema,
      // It replaces a document, which discards the old version, but loading the same text twice leaves the same result.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    withDatabaseErrors("save the policy document", async (args, caller, ctx) => {
      const limited = await checkWriteLimit(caller);
      if (limited) return limited;
      if (caller.role !== "admin") {
        return forbidden("only company admins can add or replace policy documents. You are a member of this company. Ask an admin.");
      }
      const passages = splitPolicyDocument(args.text);
      if (passages.length === 0) {
        return toolError("No numbered rules found. Write the document as numbered rules, for example '1. Discounts above 10% need a manager.', one per line, and try again.");
      }
      if (passages.length > MAX_PASSAGES) {
        return toolError(`That document has ${passages.length} rules; the limit is ${MAX_PASSAGES}. Split it into several documents.`);
      }
      const tooLong = passages.find((p) => p.content.length > MAX_PASSAGE_CHARS);
      if (tooLong) {
        return toolError(`The rule starting on line ${tooLong.line} is ${tooLong.content.length} characters long; the limit is ${MAX_PASSAGE_CHARS}. Split it into shorter rules.`);
      }
      // Embedded before the transaction, so the connection is not held while Workers AI works.
      const vectors = await embed(textsToEmbed(args.title, passages));
      const { replaced } = await forTenant(
        ctx,
        (client) => replaceDocument(client, caller.orgId, caller.userId, { documentId: args.document_id, title: args.title }, passages, vectors),
        { write: true },
      );
      const text = `Saved "${args.title}" (${args.document_id}): ${passages.length} rules${replaced ? ", replacing the previous version" : ", as a new document (nothing was replaced)"}.`;
      return { content: [{ type: "text" as const, text }], structuredContent: { saved: true as const, document_id: args.document_id, replaced, passages: passages.length } };
    }),
  );
}
