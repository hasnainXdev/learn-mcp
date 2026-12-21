import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "./db";
import { getIdentity, type HasAuthInfo } from "./identity";
import { logFailure } from "./log";
import { tenantKey } from "./tenant";

// A company's own rules, read and written for the signed-in caller's company only.
//
// WHERE THEY LIVE. In Neon (the company's own database, whichever tier it is on),
// under row-level security: the source of truth. A copy sits in Workers KV so most
// reads skip the database. The copy is a CACHE, never a second source of truth:
//   - its key starts with the company (tenantKey), so another company can never read it;
//   - it expires on its own after CACHE_TTL_SECONDS, so a missed delete cannot
//     leave a wrong value for long;
//   - it is deleted when settings change. KV is eventually consistent, so another
//     location may serve the old copy for up to about a minute after that.
// A company with no settings row has no cache entry either: "not set yet" is
// answered from Neon every time, so it is never mistaken for a default.

export const CACHE_TTL_SECONDS = 300;

export const settingsSchema = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/, "currency must be a 3-letter ISO 4217 code in capitals, such as USD or PKR."),
  fiscal_year_start_month: z
    .number()
    .int("fiscal_year_start_month must be a whole number from 1 (January) to 12 (December).")
    .min(1, "fiscal_year_start_month must be from 1 (January) to 12 (December).")
    .max(12, "fiscal_year_start_month must be from 1 (January) to 12 (December)."),
  sales_threshold: z
    .number()
    .min(0, "sales_threshold cannot be negative.")
    .max(1e11, "sales_threshold is too large."),
});
export type CompanySettings = z.infer<typeof settingsSchema>;
export type SettingsPatch = Partial<CompanySettings>;

interface SettingsRow {
  currency: string;
  fiscal_year_start_month: number;
  sales_threshold: number;
}

const SELECT_SETTINGS = `
  SELECT currency, fiscal_year_start_month::int AS fiscal_year_start_month, sales_threshold::float8 AS sales_threshold
  FROM company_settings WHERE org_id = $1`;

// The company's settings, or null when it has not set any. Cache first, then Neon.
export async function getSettings(ctx: HasAuthInfo): Promise<CompanySettings | null> {
  const caller = getIdentity(ctx);
  const key = tenantKey(caller, "settings");

  try {
    const cached = settingsSchema.safeParse(await env.SETTINGS_KV.get(key, "json"));
    if (cached.success) return cached.data;
  } catch (error) {
    // A cache that is down must not take reads down with it: go to the database.
    logFailure("settings: could not read the cache", error);
  }

  const settings = await forTenant(ctx, async (client) => {
    const { rows } = await client.query<SettingsRow>(SELECT_SETTINGS, [caller.orgId]);
    return rows[0] ? settingsSchema.parse(rows[0]) : null;
  });
  if (settings) {
    await env.SETTINGS_KV.put(key, JSON.stringify(settings), { expirationTtl: CACHE_TTL_SECONDS }).catch((error) =>
      logFailure("settings: could not fill the cache", error),
    );
  }
  return settings;
}

export type UpdateResult =
  | { ok: true; settings: CompanySettings }
  | { ok: false; missing: (keyof CompanySettings)[] };

// Changes some or all of the company's settings, in one transaction. The first
// time, all three must be given (there is no default to fill the rest from).
// The caller must already have been checked as an admin by the tool: this
// function never decides who may call it, it only writes for the caller's company.
export async function updateSettings(ctx: HasAuthInfo, patch: SettingsPatch): Promise<UpdateResult> {
  const caller = getIdentity(ctx);
  const result = await forTenant(
    ctx,
    async (client): Promise<UpdateResult> => {
      // FOR UPDATE: two admins changing different fields at once take turns
      // instead of one overwriting the other's change.
      const { rows } = await client.query<SettingsRow>(`${SELECT_SETTINGS} FOR UPDATE`, [caller.orgId]);
      const current = rows[0];
      const merged = {
        currency: patch.currency ?? current?.currency,
        fiscal_year_start_month: patch.fiscal_year_start_month ?? current?.fiscal_year_start_month,
        sales_threshold: patch.sales_threshold ?? current?.sales_threshold,
      };
      const missing = (Object.keys(merged) as (keyof CompanySettings)[]).filter((name) => merged[name] === undefined);
      if (missing.length > 0) return { ok: false, missing };

      const settings = settingsSchema.parse(merged);
      await client.query(
        `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id) DO UPDATE
           SET currency = EXCLUDED.currency,
               fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
               sales_threshold = EXCLUDED.sales_threshold,
               updated_at = now(),
               updated_by = EXCLUDED.updated_by`,
        [caller.orgId, settings.currency, settings.fiscal_year_start_month, settings.sales_threshold, caller.userId],
      );
      return { ok: true, settings };
    },
    { write: true },
  );

  // After the commit, so a reader that misses the cache sees the new row. If the
  // delete fails the old copy lives at most CACHE_TTL_SECONDS more.
  if (result.ok) {
    await env.SETTINGS_KV.delete(tenantKey(caller, "settings")).catch((error) =>
      logFailure("settings: could not clear the cache", error),
    );
  }
  return result;
}
