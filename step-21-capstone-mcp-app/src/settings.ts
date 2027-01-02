import { env } from "cloudflare:workers";
import { forTenant } from "./db";
import { tenantKey } from "./tenant";
import { asTenant } from "./settings-helpers";
import type { HasAuthInfo } from "./identity";

export interface CompanySettings {
  currency: string;
  low_stock_threshold: number;
  approval_required_above_cents: number;
}

export const DEFAULT_SETTINGS: CompanySettings = {
  currency: "USD",
  low_stock_threshold: 10,
  approval_required_above_cents: 50_000,
};

const cacheKey = (orgId: string) => tenantKey({ orgId }, "settings");

export async function getCompanySettings(ctx: HasAuthInfo): Promise<CompanySettings> {
  const caller = asTenant(ctx);
  const cached = await env.SETTINGS_KV.get<CompanySettings>(cacheKey(caller.orgId), "json");
  if (cached) return { ...DEFAULT_SETTINGS, ...cached };
  const row = await forTenant(ctx, async (client, c) => {
    const { rows } = await client.query<CompanySettings>(
      "SELECT currency, low_stock_threshold, approval_required_above_cents FROM company_settings WHERE org_id = $1",
      [c.orgId],
    );
    return rows[0] ?? null;
  });
  const settings = row ? { ...DEFAULT_SETTINGS, ...row } : { ...DEFAULT_SETTINGS };
  await env.SETTINGS_KV.put(cacheKey(caller.orgId), JSON.stringify(settings), { expirationTtl: 300 });
  return settings;
}

export async function updateCompanySettings(
  ctx: HasAuthInfo,
  patch: Partial<CompanySettings>,
): Promise<CompanySettings> {
  const current = await getCompanySettings(ctx);
  const next: CompanySettings = {
    currency: patch.currency ?? current.currency,
    low_stock_threshold: patch.low_stock_threshold ?? current.low_stock_threshold,
    approval_required_above_cents: patch.approval_required_above_cents ?? current.approval_required_above_cents,
  };
  const tenant = asTenant(ctx);
  await forTenant(
    ctx,
    async (client, caller) => {
      await client.query(
        `INSERT INTO company_settings (org_id, currency, low_stock_threshold, approval_required_above_cents, updated_by)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id) DO UPDATE
           SET currency = EXCLUDED.currency,
               low_stock_threshold = EXCLUDED.low_stock_threshold,
               approval_required_above_cents = EXCLUDED.approval_required_above_cents,
               updated_by = EXCLUDED.updated_by,
               updated_at = now()`,
        [caller.orgId, next.currency, next.low_stock_threshold, next.approval_required_above_cents, caller.userId],
      );
    },
    { write: true },
  );
  await env.SETTINGS_KV.put(cacheKey(tenant.orgId), JSON.stringify(next), { expirationTtl: 300 });
  return next;
}
