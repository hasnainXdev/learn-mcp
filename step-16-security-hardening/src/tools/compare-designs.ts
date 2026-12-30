import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, withDatabaseErrors } from "../db";
import { compareRows, scanAnomalies } from "../sales/compare";
import { filterShape, readFilters } from "../sales/filters";
import { textTable } from "../sales/format";
import { QUESTION_IDS, QUESTIONS, runQuestion, type Row } from "../sales/questions";
import { toolError } from "../tool-errors";

const inputSchema = z.object({
  question: z
    .enum(QUESTION_IDS)
    .describe("Which of the ten questions to run against both designs. The same names as answer_business_question."),
  ...filterShape,
});

const cell = z.union([z.string(), z.number(), z.null()]);
const rowSchema = z.record(z.string(), cell);

const outputSchema = z.object({
  question: z.string(),
  title: z.string(),
  columns: z.array(z.string()),
  flat: z.array(rowSchema).describe("The answer from the flat spreadsheet (staging.flat_sales)."),
  normalized: z.array(rowSchema).describe("The answer from the normalized tables."),
  comparison: z.object({
    identicalRows: z.number().describe("Rows that are exactly the same in both answers."),
    onlyInFlat: z.array(rowSchema).describe("Rows the flat answer has and the normalized one does not."),
    onlyInNormalized: z.array(rowSchema).describe("Rows the normalized answer has and the flat one does not."),
    differentValues: z
      .array(z.object({ row: z.string(), column: z.string(), flat: cell, normalized: cell }))
      .describe("Rows in both answers whose values differ."),
    truncated: z.boolean().describe("True when a list was cut short."),
  }),
  anomalies: z
    .array(
      z.object({
        kind: z.enum(["several_values_in_a_cell", "update", "price", "delete", "insert", "repeated_data"]),
        problem: z.string().describe("Which flaw of the flat design this is."),
        finding: z.string().describe("What it did to this company's data."),
        count: z.number(),
        examples: z.array(z.string()),
      }),
    )
    .describe("Flaws found in the company's flat spreadsheet. They explain differences between the two answers."),
});

export function registerCompareDesignsTool(server: McpServer): void {
  server.registerTool(
    "compare_designs",
    {
      title: "Show why the normalized design is more reliable",
      description:
        "Run one of the ten business questions against the signed-in user's company's original flat spreadsheet AND against the normalized tables, then report where the two answers differ and which flaws of the flat design explain it: several products in one cell, a customer with two cities, products sold at several prices, customers or products that exist on a single order only, and facts repeated on every row. Use it when the user asks why the design was normalized, why the old spreadsheet gave a customer two different cities or wrong totals, or wants proof that the normalized answer is the more trustworthy one. For a plain answer to a business question, use answer_business_question instead, and use describe_schema to explain the tables. The normalized answer is the one to rely on. This tool only reads and changes nothing.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withDatabaseErrors("compare the designs", async (args, { orgId }, ctx) => {
      const filters = readFilters(args);
      if (typeof filters === "string") return toolError(filters);

      const question = QUESTIONS[args.question];
      // One snapshot for everything, so both answers describe the same moment.
      const { flat, normalized, anomalies } = await forTenant(ctx, async (client) => ({
        flat: await runQuestion(client, args.question, "flat", orgId, filters),
        normalized: await runQuestion(client, args.question, "normalized", orgId, filters),
        anomalies: await scanAnomalies(client, orgId),
      }));
      if (flat.length === 0 && normalized.length === 0) {
        return toolError(
          "Nothing to compare: your company has no sales in either design for this question and period. Try a wider period, or check that sales data is loaded.",
        );
      }

      const comparison = compareRows(question, flat, normalized);
      const same = comparison.onlyInFlat.length + comparison.onlyInNormalized.length + comparison.differentValues.length === 0;

      const list = (rows: Row[]) => textTable(question.columns, rows);
      const parts = [
        `${question.title}: flat spreadsheet vs normalized tables`,
        `Flat spreadsheet:\n${list(flat)}`,
        `Normalized tables:\n${list(normalized)}`,
        same
          ? "The two answers are identical for this question. The flat design's flaws did not change this answer, but they are still there (below)."
          : `The answers differ: ${comparison.identicalRows} row(s) match, ${comparison.onlyInFlat.length} only in the flat answer, ${comparison.onlyInNormalized.length} only in the normalized one, ${comparison.differentValues.length} value(s) differ.${comparison.truncated ? " (Lists cut short.)" : ""}`,
        ...(comparison.differentValues.length
          ? ["Different values:\n" + comparison.differentValues.map((d) => `- ${d.row}, ${d.column}: flat ${d.flat ?? "-"} vs normalized ${d.normalized ?? "-"}`).join("\n")]
          : []),
        "Flaws found in the flat spreadsheet:\n" + anomalies.map((a) => `- ${a.problem}. ${a.finding}${a.examples.length ? ` For example: ${a.examples.join("; ")}.` : ""}`).join("\n"),
      ];

      return {
        content: [{ type: "text" as const, text: parts.join("\n\n") }],
        structuredContent: {
          question: args.question,
          title: question.title,
          columns: question.columns,
          flat,
          normalized,
          comparison,
          anomalies,
        },
      };
    }),
  );
}
