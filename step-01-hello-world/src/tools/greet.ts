import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Schemas are constants with no request data in them, so module scope is safe.
const inputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe("Name of the person to greet, for example 'Amina'."),
});

const outputSchema = z.object({
  greeting: z.string().describe("The greeting that was generated."),
});

export function registerGreetTool(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Greet a person by name with a short, friendly message. Use it when the user asks you to say hello to someone. It only builds a greeting: nothing is stored or sent anywhere.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Nice to meet you.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );
}
