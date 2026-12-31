import { env } from "cloudflare:workers";
import { tenantObjectName } from "../tenant";
import type { CompanyUsage } from "./company-usage-object";

// The company-wide usage counter. Named org:<orgId> (scope "company"), from the
// verified identity only, so one company's calls never count against another's.
export function companyUsage(caller: { orgId: string; userId: string }): DurableObjectStub<CompanyUsage> {
  return env.COMPANY_USAGE.get(env.COMPANY_USAGE.idFromName(tenantObjectName(caller, "company")));
}
