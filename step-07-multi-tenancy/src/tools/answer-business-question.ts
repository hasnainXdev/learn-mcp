import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, withDatabaseErrors } from "../db";
import { filterShape, readFilters } from "../sales/filters";
import { textTable } from "../sales/format";
import { QUESTION_IDS, QUESTIONS, runQuestion } from "../sales/questions";
import { toolError } from "../tool-errors";

// The model picks a question by name. It cannot write SQL: each name is one
// fixed, reviewed query in sales/questions.ts, and the filters are typed values
// that reach the database as bound parameters.
const inputSchema = z.object({
  question: z.enum(QUESTION_IDS).describe("Which question to answer. See the tool description for what each one means."),
  ...filterShape,
});

const outputSchema = z.object({
  question: z.string().describe("The question that was answered."),
  title: z.string().describe("What the question asks, in words."),
  columns: z.array(z.string()).describe("The columns of each row, in order."),
  rows: z
    .array(z.record(z.string(), z.union([z.string(), z.number(), z.null()])))
    .describe("The answer, one object per row. Amounts are in US dollars."),
  rowCount: z.number(),
  filters: z.object({
    from_date: z.string().optional(),
    to_date: z.string().optional(),
    limit: z.number(),
  }),
});

const menu = QUESTION_IDS.map((id) => `- ${id}: ${QUESTIONS[id].title}. ${QUESTIONS[id].answers}`).join("\n");

export function registerAnswerBusinessQuestionTool(server: McpServer): void {
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question from the data",
      description: `Answer one of ten named questions about the signed-in user's company's sales, from the normalized sales database. Pick the question that matches what the user asked. The numbers come from fixed, reviewed queries, so they are exact: report them as returned and never estimate or invent figures. Amounts are in US dollars.

The questions:
${menu}

Optional from_date and to_date (YYYY-MM-DD) limit the period, and limit sets how many rows the "top" and "latest" questions return. If the user asks something none of these cover, say so plainly rather than forcing the closest question, and offer the questions above. Use describe_schema to explain how the data is organised, and compare_designs to show why the normalized design gives more reliable answers than the original spreadsheet. To browse individual orders page by page use list_orders; for totals by month, product or customer with a grand total use get_sales_summary. This tool only reads and changes nothing.`,
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withDatabaseErrors("answer the question", async (args, { orgId }, ctx) => {
      const filters = readFilters(args);
      if (typeof filters === "string") return toolError(filters);

      const question = QUESTIONS[args.question];
      const { rows, hasData } = await forTenant(ctx, async (client) => {
        const rows = await runQuestion(client, args.question, "normalized", orgId, filters);
        // An empty answer means two different things: no sales in the period, or
        // no sales data at all. Say which, so the model does not guess.
        const hasData =
          rows.length > 0 ||
          (await client.query("SELECT EXISTS (SELECT 1 FROM orders WHERE org_id = $1) AS has", [orgId])).rows[0].has;
        return { rows, hasData: Boolean(hasData) };
      });

      const used = question.uses;
      const shownFilters = {
        ...(used.includes("from") && args.from_date ? { from_date: args.from_date } : {}),
        ...(used.includes("to") && args.to_date ? { to_date: args.to_date } : {}),
        limit: args.limit,
      };
      const period =
        used.includes("from") && (args.from_date || args.to_date)
          ? ` for ${args.from_date ?? "the start"} to ${args.to_date ?? "the end"}`
          : "";
      const empty = hasData
        ? `No sales matched${period}. Try a wider period.`
        : "Your company has no sales data loaded yet, so there is nothing to report. It is loaded with the seed script (npm run db:seed) or by an import.";
      const header = `${question.title}${period} (US dollars)`;

      return {
        content: [{ type: "text" as const, text: rows.length ? `${header}\n${textTable(question.columns, rows)}` : `${header}\n${empty}` }],
        structuredContent: {
          question: args.question,
          title: question.title,
          columns: question.columns,
          rows,
          rowCount: rows.length,
          filters: shownFilters,
        },
      };
    }),
  );
}
