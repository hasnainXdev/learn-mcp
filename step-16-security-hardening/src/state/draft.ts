import { z } from "zod";

// The draft order kept in a user's UserState object. It holds what the user has
// said so far, and nothing is checked against the database until submit_draft.
// The shape mirrors create_order's input, so submitting is the same logic.

export const MAX_LINES = 20;
export const MAX_QUANTITY = 1000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

export const draftLineSchema = z
  .object({
    product_id: z.number().int("product_id must be a whole number.").positive("product_id must be a positive whole number.").optional().describe("The product's id. Give this or product_name, not both."),
    product_name: z.string().trim().min(1, "product_name cannot be empty.").max(100, "product_name is too long (100 characters at most).").optional().describe("The product's exact name. Not case sensitive. Give this or product_id, not both."),
    quantity: z.number().int("quantity must be a whole number of units.").min(1, "quantity must be at least 1.").max(MAX_QUANTITY, `quantity is too large: ${MAX_QUANTITY} units per line at most.`).describe(`How many units, 1 to ${MAX_QUANTITY}.`),
  })
  .strict();
export type DraftLine = z.infer<typeof draftLineSchema>;

export const draftSchema = z.object({
  // A new id on every change, so a retry of an unchanged draft can be recognised
  // as the same order (see draft_submissions), and an edited draft is a new one.
  id: z.string(),
  customer_id: z.number().optional(),
  customer_name: z.string().optional(),
  order_date: z.string().optional(),
  items: z.array(draftLineSchema.extend({ quantity: z.number() })),
  updated_at: z.string().describe("When the draft was last changed (ISO time)."),
  expires_at: z.string().describe("When an untouched draft is cleared (ISO time)."),
});
export type Draft = z.infer<typeof draftSchema>;

export interface DraftChange {
  customer_id?: number;
  customer_name?: string;
  order_date?: string;
  items?: DraftLine[];
}

const lineKey = (line: DraftLine) => (line.product_id !== undefined ? `id:${line.product_id}` : `name:${(line.product_name ?? "").toLowerCase()}`);

// Applies a change to a draft (or starts one). Returns the new draft, or what is wrong.
export function applyChange(current: Draft | undefined, change: DraftChange, now: number): { ok: true; draft: Draft } | { ok: false; problem: string } {
  const items = (current?.items ?? []).map((line) => ({ ...line }));
  for (const incoming of change.items ?? []) {
    const existing = items.find((line) => lineKey(line) === lineKey(incoming));
    if (existing) {
      existing.quantity += incoming.quantity;
      if (existing.quantity > MAX_QUANTITY) {
        return { ok: false, problem: `That would make ${existing.quantity} units of one product, and ${MAX_QUANTITY} per line is the most. Nothing was changed.` };
      }
    } else {
      items.push({ ...incoming });
    }
  }
  if (items.length > MAX_LINES) {
    return { ok: false, problem: `The draft would have ${items.length} lines, and ${MAX_LINES} is the most. Nothing was changed. Submit this draft first, or clear it.` };
  }

  const draft: Draft = {
    id: crypto.randomUUID(),
    items,
    updated_at: new Date(now).toISOString(),
    expires_at: new Date(now + DRAFT_TTL_MS).toISOString(),
  };
  // Giving a customer by id replaces a customer given by name, and the other way round.
  const customer_id = change.customer_id ?? (change.customer_name === undefined ? current?.customer_id : undefined);
  const customer_name = change.customer_name ?? (change.customer_id === undefined ? current?.customer_name : undefined);
  if (customer_id !== undefined) draft.customer_id = customer_id;
  if (customer_name !== undefined) draft.customer_name = customer_name;
  const order_date = change.order_date ?? current?.order_date;
  if (order_date !== undefined) draft.order_date = order_date;
  return { ok: true, draft };
}
