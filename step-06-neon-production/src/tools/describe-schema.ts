import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, withDatabaseErrors } from "../db";
import { describeTables, TABLE_IDS, type TableInfo } from "../sales/schema-info";

const inputSchema = z.object({
  table: z
    .enum(TABLE_IDS)
    .optional()
    .describe(
      "One table to describe. Leave it out to describe all six: customers, categories, products, orders, order_items and flat_sales (the original spreadsheet).",
    ),
});

const outputSchema = z.object({
  tables: z.array(
    z.object({
      table: z.string().describe("Table name. flat_sales is the original spreadsheet."),
      description: z.string().describe("What one row of the table is."),
      rowsInYourCompany: z.number().describe("How many rows the signed-in user's company has in this table."),
      columns: z.array(
        z.object({
          name: z.string(),
          type: z.string().describe("The Postgres type, for example integer, text or numeric(10,2)."),
          nullable: z.boolean().describe("False means the column can never be empty."),
          note: z.string().optional().describe("Why this column exists, where the name is not enough."),
        }),
      ),
      primaryKey: z.array(z.string()).describe("The columns that identify one row. Empty for none."),
      foreignKeys: z
        .array(
          z.object({
            columns: z.array(z.string()).describe("Columns in this table."),
            references: z.object({ table: z.string(), columns: z.array(z.string()) }),
          }),
        )
        .describe("Links to other tables: these columns must match a row in the referenced table."),
      uniqueKeys: z.array(z.array(z.string())).describe("Column sets that may not repeat."),
      checks: z.array(z.string()).describe("Rules every row must follow, as written in the database."),
    }),
  ),
  note: z.string(),
});

const NOTE =
  "Every table has an org_id column naming the company that owns each row, and it is part of every key. The tools filter by the signed-in user's company automatically: never ask the user for it.";

function describeInText(t: TableInfo): string {
  const columns = t.columns.map((c) => `${c.name} ${c.type}${c.nullable ? "" : " not null"}`).join(", ");
  const links = t.foreignKeys.map((f) => `(${f.columns.join(", ")}) -> ${f.references.table}(${f.references.columns.join(", ")})`);
  return [
    `${t.table} (${t.rowsInYourCompany} rows in your company): ${t.description}`,
    `  columns: ${columns}`,
    `  primary key: (${t.primaryKey.join(", ")})`,
    ...(links.length ? [`  foreign keys: ${links.join("; ")}`] : []),
    ...(t.uniqueKeys.length ? [`  unique: ${t.uniqueKeys.map((u) => `(${u.join(", ")})`).join("; ")}`] : []),
  ].join("\n");
}

export function registerDescribeSchemaTool(server: McpServer): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Explain how the sales data is organised",
      description:
        "Describe the sales database: its tables, each table's columns and types, primary keys, foreign keys (how tables link) and rules, plus how many rows the signed-in user's company has in each. Use it when the user asks how the data is structured, what a table or column means, how orders relate to customers and products, or why the design looks the way it does, and before explaining a result from answer_business_question. It also describes flat_sales, the original spreadsheet the design came from. It does not return sales data itself: use answer_business_question for figures. It only reads the schema and your company's row counts, and changes nothing.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withDatabaseErrors("describe the schema", async ({ table }, { orgId }, ctx) => {
      const tables = await forTenant(ctx, (client) => describeTables(client, orgId, table));
      return {
        content: [{ type: "text" as const, text: `${tables.map(describeInText).join("\n\n")}\n\n${NOTE}` }],
        structuredContent: { tables, note: NOTE },
      };
    }),
  );
}
