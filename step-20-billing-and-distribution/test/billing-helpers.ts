import { asOwner } from "./db-helpers";

// Puts a company on a plan directly, as Stripe's webhook would have. Tests only.
export const givePlan = (orgId: string, plan: "free" | "pro" | "team", status: "active" | "canceled" = "active") =>
  asOwner((client) =>
    client.query(
      "INSERT INTO company_plans (org_id, plan, status) VALUES ($1, $2, $3) ON CONFLICT (org_id) DO UPDATE SET plan = EXCLUDED.plan, status = EXCLUDED.status",
      [orgId, plan, status],
    ),
  );
