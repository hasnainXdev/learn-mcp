import { DurableObject } from "cloudflare:workers";
import { monthResetDate } from "../billing/plans";

// One CompanyUsage object per company (named org:<orgId> by tenantObjectName).
// It counts this month's tool calls for the whole company, with strong consistency
// per company: twenty calls arriving at once are handled one at a time, so they
// cannot all read the same old count and pass a limit with one call left.
//
// The counter is a quota, not a business database: orders and plans live in Neon.

export interface UsageSnapshot {
  month: string;
  used: number;
  limit: number;
  remaining: number;
  allowed: boolean;
  resetDate: string;
}

export class CompanyUsage extends DurableObject<Env> {
  private key(month: string): string {
    return `usage:${month}`;
  }

  async consume(month: string, limit: number, units = 1): Promise<UsageSnapshot> {
    return this.ctx.storage.transaction(async (txn) => {
      const stored = await txn.get<{ month: string; count: number }>(this.key(month));
      const used = stored?.month === month ? stored.count : 0;
      const allowed = used + units <= limit;
      const next = allowed ? used + units : used;
      if (allowed) await txn.put(this.key(month), { month, count: next });
      return {
        month,
        used: next,
        limit,
        remaining: Math.max(0, limit - next),
        allowed,
        resetDate: monthResetDate(month),
      };
    });
  }

  async read(month: string, limit: number): Promise<UsageSnapshot> {
    const stored = await this.ctx.storage.get<{ month: string; count: number }>(this.key(month));
    const used = stored?.month === month ? stored.count : 0;
    return { month, used, limit, remaining: Math.max(0, limit - used), allowed: used < limit, resetDate: monthResetDate(month) };
  }
}
