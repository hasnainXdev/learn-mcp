import { env } from "cloudflare:workers";

// Three plans for the sales server (step 20). Limits are monthly tool calls per
// company, chosen from what a call costs on Workers, Hyperdrive and Neon: free
// covers a trial, Pro covers a small distributor, Team covers a busy one.

export const PLANS = {
  free: { id: "free", label: "Free", monthlyLimit: 100, priceUsd: 0, stripePriceEnv: "" },
  pro: { id: "pro", label: "Pro", monthlyLimit: 2_000, priceUsd: 19, stripePriceEnv: "STRIPE_PRICE_PRO" },
  team: { id: "team", label: "Team", monthlyLimit: 10_000, priceUsd: 79, stripePriceEnv: "STRIPE_PRICE_TEAM" },
} as const;

export type PlanId = keyof typeof PLANS;
export type PaidPlanId = Exclude<PlanId, "free">;
export const PAID_PLANS: readonly PaidPlanId[] = ["pro", "team"];

export function isPlanId(value: string): value is PlanId {
  return value === "free" || value === "pro" || value === "team";
}

export function planOf(value: string): (typeof PLANS)[PlanId] {
  return isPlanId(value) ? PLANS[value] : PLANS.free;
}

// The UTC month key used by the usage Durable Object (YYYY-MM).
export function currentMonth(now = new Date()): string {
  return now.toISOString().slice(0, 7);
}

export function monthResetDate(month: string): string {
  const [year, monthNumber] = month.split("-").map(Number);
  return new Date(Date.UTC(year, monthNumber, 1)).toISOString().slice(0, 10);
}

// A ChatGPT plugin may not show plans, promote upgrades or link to checkout
// (OpenAI's plugin guidelines, section 5.1). A listing sets CHATGPT_LISTING=true
// on its Worker: the limits stay, the upgrade links disappear.
export function showUpgradeLink(): boolean {
  return (env as { CHATGPT_LISTING?: string }).CHATGPT_LISTING !== "true";
}
