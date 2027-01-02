import { z } from "zod";
import { forTenant } from "../db";
import { getIdentity, type HasAuthInfo } from "../identity";

export const FIELD_MAX = 600;
const noControlCharacters = /^[^\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]*$/;

export const fieldSchema = z
  .string()
  .trim()
  .max(FIELD_MAX, `Keep each part to ${FIELD_MAX} characters or fewer.`)
  .regex(noControlCharacters, "Use plain text only: no control characters.");

export const playbookSchema = z.object({
  reorder_rules: fieldSchema,
  receiving_notes: fieldSchema,
  signoff_steps: fieldSchema,
});
export type Playbook = z.infer<typeof playbookSchema>;
export type PlaybookPatch = Partial<Playbook>;

const SELECT = "SELECT reorder_rules, receiving_notes, signoff_steps FROM company_playbooks WHERE org_id = $1";

export async function getPlaybook(ctx: HasAuthInfo): Promise<Playbook | null> {
  const { orgId } = getIdentity(ctx);
  return forTenant(ctx, async (client) => {
    const { rows } = await client.query<Playbook>(SELECT, [orgId]);
    return rows[0] ? playbookSchema.parse(rows[0]) : null;
  });
}

export async function updatePlaybook(ctx: HasAuthInfo, patch: PlaybookPatch): Promise<Playbook> {
  const { orgId, userId } = getIdentity(ctx);
  return forTenant(
    ctx,
    async (client) => {
      const { rows } = await client.query<Playbook>(`${SELECT} FOR UPDATE`, [orgId]);
      const current = rows[0];
      const merged = playbookSchema.parse({
        reorder_rules: patch.reorder_rules ?? current?.reorder_rules ?? "",
        receiving_notes: patch.receiving_notes ?? current?.receiving_notes ?? "",
        signoff_steps: patch.signoff_steps ?? current?.signoff_steps ?? "",
      });
      await client.query(
        `INSERT INTO company_playbooks (org_id, reorder_rules, receiving_notes, signoff_steps, updated_by)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id) DO UPDATE
           SET reorder_rules = EXCLUDED.reorder_rules, receiving_notes = EXCLUDED.receiving_notes,
               signoff_steps = EXCLUDED.signoff_steps, updated_at = now(), updated_by = EXCLUDED.updated_by`,
        [orgId, merged.reorder_rules, merged.receiving_notes, merged.signoff_steps, userId],
      );
      return merged;
    },
    { write: true },
  );
}
