import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const inputSchema = z.object({
  timezone: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe(
      "IANA time zone name, for example 'Asia/Karachi', 'America/New_York' or 'UTC'. Defaults to UTC when omitted.",
    ),
});

const outputSchema = z.object({
  timezone: z.string().describe("The IANA time zone the time is shown in."),
  time: z
    .string()
    .describe("Current local time in that zone, as YYYY-MM-DDTHH:mm:ss+hh:mm."),
  utc: z.string().describe("The same instant in UTC, as an ISO 8601 string."),
});

// Formats an instant as local time in `timeZone`. Returns null when the zone
// name is not a valid IANA name, so the tool can give a recoverable error.
function formatInZone(now: Date, timeZone: string) {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      timeZoneName: "longOffset",
    });
  } catch {
    return null;
  }

  const parts = Object.fromEntries(
    formatter.formatToParts(now).map((part) => [part.type, part.value]),
  );
  // longOffset gives "GMT+05:00", or just "GMT" for UTC.
  const offset = (parts.timeZoneName ?? "GMT").replace("GMT", "") || "+00:00";

  return {
    timezone: formatter.resolvedOptions().timeZone,
    time: `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`,
    utc: now.toISOString(),
  };
}

export function registerGetTimeTool(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Get the current date and time in an IANA time zone (UTC by default). Use it when the user asks what time or date it is right now. It reports the present moment only; it cannot convert other times or do date arithmetic.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const requested = timezone ?? "UTC";
      // Read the clock inside the callback, never at module scope, so every
      // call sees the real current time.
      const result = formatInZone(new Date(), requested);

      if (result === null) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown time zone "${requested}". Use an IANA name such as "Asia/Karachi", "Europe/London" or "UTC", or omit timezone to get UTC.`,
            },
          ],
        };
      }

      return {
        content: [
          { type: "text", text: `${result.time} (${result.timezone})` },
        ],
        structuredContent: result,
      };
    },
  );
}
