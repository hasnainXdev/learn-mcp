// The shared skill: the same text for every company. It is a procedure that spans
// several tools, which is what belongs in a skill (a rule that must hold on EVERY
// call, such as a limit or a unit, stays in the tool's own description, because a
// client that never loads the skill still sees the descriptions).
//
// Version it like code: change the text here, and the file digests the server
// publishes change with it, so a client sees new content and asks to approve it again.

export const MONTHLY_SALES_REVIEW = "monthly-sales-review";

export const monthlySalesReviewFiles: Record<string, string> = {
  "SKILL.md": `---
name: monthly-sales-review
description: Prepare a monthly sales review for this company by pulling the month's figures, comparing with the previous month and the best sellers, showing the right screens and writing a short summary with recommendations. Use it when asked for a sales review, a monthly report, how we did last month, or a sales summary for a manager.
---

# Monthly sales review

Follow these steps in order. Use the tools' own data; never estimate a figure.

1. **Settle the month.** If the user did not name one, review the most recent complete month. Work out its first and last day (YYYY-MM-DD).
2. **Company rules.** Call get_company_settings for the currency, the fiscal year start and the sales threshold. If the company-playbook skill is available, read it for targets, terms and sign-off steps and use only what it quotes.
3. **The trend.** Call get_sales_summary with group_by "month" (limit 12) to place the month in the last year. Say whether it is up or down on the month before and on the average, with the percentage.
4. **What drove it.** Call get_sales_summary with group_by "product", then "customer", with from_date and to_date set to the month. Name the top three of each and what share of the month's revenue they are.
5. **Unusual orders.** Call list_orders for the month and look for orders far above the sales threshold or from a customer who is new this month. Mention at most three.
5b. **One screen.** When the user wants the whole picture at once, call show_dashboard instead of several tools: panels revenue_kpis, monthly_trend and top_customers for the month's period (use a period preset such as last_month; never work out dates yourself). It shows the figures, the trend and the best customers together, and it can add the forecast (always an estimate) and what is in progress.
6. **Show, then say.** The sales chart and orders table open by themselves when you call those tools in a chat that can draw screens. Do not repeat what they show; add the one thing each tells the reader.
7. **Write it.** Use the layout in references/review-template.md. Keep it under 200 words. End with exactly three recommendations, each tied to a figure above.

Rules: state amounts in the company's currency from step 2 (the tools report US dollars, so say so if the company's currency differs and do not convert). If a tool returns no data for the month, say so and stop; do not fill the gap. This review only reads data: do not create or change anything.
`,
  "references/review-template.md": `# Review layout

**Headline** (one sentence: revenue for the month, change on the previous month).

**Numbers** (three or four bullets): revenue, orders, average order value, best product, best customer.

**Against the company's targets** (only if the company-playbook skill quoted any; otherwise leave this out entirely).

**Worth a look** (up to three orders or customers, one line each, with the order number).

**Recommendations** (exactly three, numbered, each naming the figure it comes from).
`,
};
