import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, withDatabaseErrors } from "../db";
import { embed, similarityThreshold } from "../embeddings";
import { nearestPassages } from "../search/policies";

const TOP_K = 3;

// The company is never an input: it is the one the person connected to.
const inputSchema = z.object({
  question: z
    .string()
    .trim()
    .min(3, "question is too short. Ask it in a full sentence, in the user's own words.")
    .max(500, "question is too long. Use 500 characters at most: one question, in the user's own words.")
    .describe("The user's question about the company's sales policies, as they asked it, for example 'can I give a new customer 15% off?'. Do not rewrite it into keywords."),
});

const outputSchema = z.object({
  abstained: z.boolean().describe("True when no passage was close enough to count as an answer."),
  message: z.string().describe("What to do with the result."),
  passages: z
    .array(
      z.object({
        document: z.string().describe("The document's id, for example 'discounts'. Cite it."),
        title: z.string(),
        line: z.number().describe("The line of the document where the rule starts. Cite it."),
        text: z.string().describe("The rule, word for word. Quote it; do not paraphrase numbers."),
        similarity: z.number().describe("1 is identical in meaning, 0 is unrelated."),
      }),
    )
    .describe("Up to three passages, closest first. Empty when abstained is true."),
});

export function registerSearchSalesPolicyTool(server: McpServer): void {
  server.registerTool(
    "search_sales_policy",
    {
      title: "Search the company's sales policies",
      description: `Find what the signed-in user's company's own written sales policies (discounts, returns, credit terms and any other documents it has loaded) say about a question. It searches by meaning, so pass the question as the user asked it: "can I give a new customer 15% off?" finds the discount rule even if the policy never says "new customer".

It returns up to three rules, each with its document and line number. Answer ONLY from what it returns, and cite the document and line for every rule you use ("discounts, line 4"). Quote numbers exactly as written.

If it returns abstained: true, nothing in the company's policies is close enough to the question. Then say plainly that the policies do not cover it and suggest asking a manager. Do not answer from general knowledge and do not guess a rule. Each company sees only its own documents, and two companies may have different rules for the same question. This tool only reads and changes nothing.`,
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withDatabaseErrors("search the sales policies", async (args, { orgId }, ctx) => {
      // Embedded BEFORE the transaction: the database connection is not held while Workers AI works.
      const [question] = await embed([args.question]);
      const hits = await forTenant(ctx, (client) => nearestPassages(client, orgId, question, TOP_K));
      const threshold = similarityThreshold();
      const passages = hits
        .filter((hit) => hit.similarity >= threshold)
        .map((hit) => ({
          document: hit.document_id,
          title: hit.title,
          line: hit.line,
          text: hit.content,
          similarity: Math.round(hit.similarity * 1000) / 1000,
        }));

      if (passages.length === 0) {
        const message = "No policy passage is close enough to this question. Tell the user plainly that the company's policies do not cover it, and suggest asking a manager. Do not answer from general knowledge.";
        return { content: [{ type: "text" as const, text: message }], structuredContent: { abstained: true, message, passages: [] } };
      }
      const message = "Answer only from these rules and cite the document and line of each one you use.";
      const text = [message, ...passages.map((p) => `- ${p.title}, line ${p.line} (${p.document}, similarity ${p.similarity}): ${p.text}`)].join("\n");
      return { content: [{ type: "text" as const, text }], structuredContent: { abstained: false, message, passages } };
    }),
  );
}
