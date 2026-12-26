import { z } from "zod";
import { MAX_ROWS, ROWS_PER_MESSAGE, queuedRowSchema } from "./rows";

// What goes on the queue. Every message carries the TENANT ENVELOPE (company, person,
// request) taken from the verified request that started the import, so the consumer
// knows whose work this is without trusting anything in the file. The same id pattern
// the database enforces on org_id keeps a bad envelope from ever reaching a query.
const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export const importMessageSchema = z.object({
  envelope: z.object({ orgId: id, userId: id, requestId: z.string().min(1).max(100) }),
  importId: z.string().regex(/^[0-9a-f-]{36}$/),
  batch: z.number().int().min(1).max(Math.ceil(MAX_ROWS / ROWS_PER_MESSAGE)),
  rows: z.array(queuedRowSchema).min(1).max(ROWS_PER_MESSAGE),
});
export type ImportMessage = z.infer<typeof importMessageSchema>;
