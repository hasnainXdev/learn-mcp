import { z } from "zod";
import type { Filters } from "./questions";

// The filters a person can set on a business question. They are typed and
// bounded, and they reach SQL only as bound parameters (see questions.ts).

const isRealDate = (text: string) => {
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text;
};

export const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Write the date as YYYY-MM-DD, for example 2026-03-31.")
  .refine(isRealDate, "That date does not exist. Write a real date as YYYY-MM-DD.");

export const filterShape = {
  from_date: dateSchema
    .optional()
    .describe("First day to include, as YYYY-MM-DD. Leave it out for no start limit. Ignored by questions about all customers or prices."),
  to_date: dateSchema
    .optional()
    .describe("Last day to include, as YYYY-MM-DD. Leave it out for no end limit."),
  limit: z
    .number()
    .int("limit must be a whole number from 1 to 50.")
    .min(1, "limit is too small. Use a whole number from 1 to 50.")
    .max(50, "limit is too large. Use a whole number from 1 to 50.")
    .default(10)
    .describe("How many rows to return for the questions that list top or latest items, 1 to 50. Defaults to 10."),
};

// Returns the filters, or a message that says what to fix.
export function readFilters(args: { from_date?: string; to_date?: string; limit: number }): Filters | string {
  if (args.from_date && args.to_date && args.from_date > args.to_date) {
    return `from_date (${args.from_date}) is after to_date (${args.to_date}). Swap them, or leave one out.`;
  }
  return { from: args.from_date, to: args.to_date, limit: args.limit };
}
