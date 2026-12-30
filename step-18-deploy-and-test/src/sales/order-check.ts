// Checks on an order's input that need no database, shared by create_order and
// submit_draft so a draft is held to exactly the same rules as an order.

const EARLIEST_DATE = "2000-01-01";

export interface OrderLike {
  customer_id?: number;
  customer_name?: string;
  order_date?: string;
  items: { product_id?: number; product_name?: string }[];
}

export function today(): string {
  return new Date().toISOString().slice(0, 10);
}

// Every problem at once, so the model can fix them all in one retry.
export function checkOrderInput(args: OrderLike): string[] {
  const problems: string[] = [];

  if ((args.customer_id === undefined) === (args.customer_name === undefined)) {
    problems.push(
      args.customer_id === undefined
        ? "Say which customer: give customer_id or customer_name."
        : "Give customer_id or customer_name, not both.",
    );
  }

  args.items.forEach((item, index) => {
    if ((item.product_id === undefined) === (item.product_name === undefined)) {
      problems.push(
        item.product_id === undefined
          ? `items[${index}]: say which product, with product_id or product_name.`
          : `items[${index}]: give product_id or product_name, not both.`,
      );
    }
  });

  if (args.order_date !== undefined) {
    if (args.order_date > today()) problems.push(`order_date ${args.order_date} is in the future. Use today (${today()}) or an earlier day, or leave it out.`);
    else if (args.order_date < EARLIEST_DATE) problems.push(`order_date ${args.order_date} is too long ago. Check the year.`);
  }
  return problems;
}
