import { z } from "zod";
import { forTenant } from "../db";
import { getIdentity, type HasAuthInfo } from "../identity";

// A company's playbook: three short texts an admin writes. They are DATA. The
// skill shows them as quoted text under a heading that says so (render.ts), the
// limits keep them short, and nothing here ever runs or interprets them.

export const FIELD_MAX = 600;

// Letters, digits, punctuation and line breaks; no control characters (they hide
// text from the person reviewing it and have no use in a playbook).
const noControlCharacters = /^[^\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]*$/;

export const fieldSchema = z
  .string()
  .trim()
  .max(FIELD_MAX, `Keep each part to ${FIELD_MAX} characters or fewer.`)
  .regex(noControlCharacters, "Use plain text only: no control characters.");

export const playbookSchema = z.object({
  sales_targets: fieldSchema,
  product_terms: fieldSchema,
  signoff_steps: fieldSchema,
});
export type Playbook = z.infer<typeof playbookSchema>;
export type PlaybookPatch = Partial<Playbook>;

const SELECT = "SELECT sales_targets, product_terms, signoff_steps FROM company_playbooks WHERE org_id = $1";

// The caller's company's playbook, or null when it has none. The company comes
// from the verified token (getIdentity), never from anything the caller sent.
export async function getPlaybook(ctx: HasAuthInfo): Promise<Playbook | null> {
  const { orgId } = getIdentity(ctx);
  return forTenant(ctx, async (client) => {
    const { rows } = await client.query<Playbook>(SELECT, [orgId]);
    return rows[0] ? playbookSchema.parse(rows[0]) : null;
  });
}

// Changes some or all of the three parts. The caller must already have been
// checked as an admin by the tool; this only writes for the caller's company.
export async function updatePlaybook(ctx: HasAuthInfo, patch: PlaybookPatch): Promise<Playbook> {
  const { orgId, userId } = getIdentity(ctx);
  return forTenant(
    ctx,
    async (client) => {
      // FOR UPDATE: two admins editing different parts take turns instead of one overwriting the other.
      const { rows } = await client.query<Playbook>(`${SELECT} FOR UPDATE`, [orgId]);
      const current = rows[0];
      const merged = playbookSchema.parse({
        sales_targets: patch.sales_targets ?? current?.sales_targets ?? "",
        product_terms: patch.product_terms ?? current?.product_terms ?? "",
        signoff_steps: patch.signoff_steps ?? current?.signoff_steps ?? "",
      });
      await client.query(
        `INSERT INTO company_playbooks (org_id, sales_targets, product_terms, signoff_steps, updated_by)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id) DO UPDATE
           SET sales_targets = EXCLUDED.sales_targets, product_terms = EXCLUDED.product_terms,
               signoff_steps = EXCLUDED.signoff_steps, updated_at = now(), updated_by = EXCLUDED.updated_by`,
        [orgId, merged.sales_targets, merged.product_terms, merged.signoff_steps, userId],
      );
      return merged;
    },
    { write: true },
  );
}
