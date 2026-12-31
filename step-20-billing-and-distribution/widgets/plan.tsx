import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { isNumber, isObject, isString, Status, useToolView } from "./shared";

interface Plan {
  plan: string;
  status: string;
  limit: number;
  used: number;
  remaining: number;
  reset_date: string;
  show_upgrade_link: boolean;
  can_upgrade: boolean;
  checkout_url?: string;
}

function parsePlan(value: unknown): Plan | null {
  if (!isObject(value)) return null;
  if (!isString(value.plan) || !isString(value.status) || !isNumber(value.limit) || !isNumber(value.used) || !isNumber(value.remaining) || !isString(value.reset_date)) return null;
  return {
    plan: value.plan,
    status: value.status,
    limit: value.limit,
    used: value.used,
    remaining: value.remaining,
    reset_date: value.reset_date,
    show_upgrade_link: value.show_upgrade_link === true,
    can_upgrade: value.can_upgrade === true,
    ...(isString(value.checkout_url) ? { checkout_url: value.checkout_url } : {}),
  };
}

function PlanPanel() {
  const { view } = useToolView("plan", parsePlan);
  if (view.status !== "ready") return <Status view={view} what="your plan" />;
  const plan = view.data;
  const percent = plan.limit > 0 ? Math.min(100, Math.round((plan.used / plan.limit) * 100)) : 0;
  const title = plan.plan.charAt(0).toUpperCase() + plan.plan.slice(1);

  return (
    <section aria-label="Plan and usage">
      <header className="bar">
        <h1>{title} plan</h1>
        <span className="note">{plan.status}</span>
      </header>
      <p role="status">
        <strong>{plan.used} of {plan.limit}</strong> tool calls used this month, <strong>{plan.remaining}</strong> left
      </p>
      <div role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label="Monthly usage" className="track">
        <span className="fill" style={{ width: `${percent}%` }} />
      </div>
      <p className="note">Count resets on {plan.reset_date} (UTC).</p>
      {plan.show_upgrade_link && plan.checkout_url && (
        <p><a href={plan.checkout_url} target="_blank" rel="noopener noreferrer">Open Stripe Checkout</a> <span className="note">(payment happens on Stripe, outside the chat)</span></p>
      )}
      {plan.show_upgrade_link && !plan.checkout_url && plan.can_upgrade && (
        <p className="note">Ask Claude to run request_upgrade with pro or team to open a Stripe Checkout link.</p>
      )}
    </section>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PlanPanel />
  </StrictMode>,
);
