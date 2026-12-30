import type { Client } from "pg";
import { salesSummary } from "../sales/summary";
import { projectLinear } from "./forecast";
import { completeMonthsWindow, nextMonths } from "./period";
import type { PanelData } from "./panels";

const LEARN_FROM = 6;
const AHEAD = 3;

// Last six complete months of revenue, then three estimated months after them.
export async function forecastPanel(client: Client, orgId: string, today: Date): Promise<PanelData> {
  const window = completeMonthsWindow(today, LEARN_FROM);
  const s = await salesSummary(client, orgId, "month", { from: window.from, to: window.to, limit: LEARN_FROM });
  const actual = s.rows.map((r) => ({ label: String(r.month), value: Number(r.revenue) }));
  const projected = projectLinear(actual.map((a) => a.value), AHEAD);
  if (projected.length === 0) {
    return { kind: "chart", title: "Revenue forecast", orientation: "columns", format: "money", series: actual, note: "There are fewer than three complete months of sales, which is not enough to estimate a trend." };
  }
  const labels = nextMonths(actual[actual.length - 1].label, AHEAD);
  return {
    kind: "chart",
    title: "Revenue forecast",
    orientation: "columns",
    format: "money",
    series: [...actual, ...projected.map((value, i) => ({ label: labels[i], value, estimate: true }))],
    note: `The last ${actual.length} complete months, then an ESTIMATE of the next ${AHEAD}: a straight-line trend through those months. It does not know about seasons or promotions.`,
  };
}
