import type { Client } from "pg";

// The ten business questions the model can ask, each as FIXED SQL that was
// written and reviewed here. The model picks a question by name and may set a
// few typed filters; it never writes SQL, and nothing it sends is put into the
// SQL text. Every value reaches Postgres as a bound parameter ($1, $2, ...).
//
// Every question comes in two versions that answer the same thing:
//   normalized  from customers, products, orders, order_items ... (step 5's design)
//   flat        from staging.flat_sales, the original spreadsheet
// answer_business_question runs the normalized one. compare_designs runs both.
//
// Parameters, in this order:
//   $1  the company (from the verified token, never from the model)
//   then, only for the filters a question uses (see `uses`), in this order:
//   from  the first day to include   to  the last day to include   limit  how many rows
// So a question that uses ["from", "to", "limit"] has $2, $3 and $4, one that
// uses ["limit"] has just $2, and one that uses [] has only $1.
//
// Every table is filtered by org_id = $1, and joins carry org_id too, so a
// company's question can only ever read that company's rows.

export const QUESTION_IDS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "customers_by_city",
  "average_order_value",
  "largest_orders",
  "recent_orders",
  "price_changes",
] as const;
export type QuestionId = (typeof QUESTION_IDS)[number];

export type Filter = "from" | "to" | "limit";

export interface Question {
  title: string;
  // Shown to the model: what it answers and when to pick it.
  answers: string;
  uses: Filter[];
  // The result columns, in order, and the column(s) that identify a row (for compare_designs).
  columns: string[];
  key: string[];
  normalized: string;
  flat: string;
}

export interface Filters {
  from?: string;
  to?: string;
  limit: number;
}

export type Cell = string | number | null;
export type Row = Record<string, Cell>;

// "Orders between from and to", in the two designs. $2 and $3 are from and to.
export const N_DATES = "($2::date IS NULL OR o.order_date >= $2::date) AND ($3::date IS NULL OR o.order_date <= $3::date)";
const F_DATES = "($2::date IS NULL OR order_date >= $2::date) AND ($3::date IS NULL OR order_date <= $3::date)";

export const QUESTIONS: Record<QuestionId, Question> = {
  monthly_revenue: {
    title: "Revenue and number of orders for each month",
    answers: "Use for 'how are sales trending', 'revenue by month', 'what was our best month'.",
    uses: ["from", "to"],
    columns: ["month", "orders", "revenue"],
    key: ["month"],
    normalized: `
      SELECT to_char(o.order_date, 'YYYY-MM') AS month,
             count(DISTINCT o.order_id)::int AS orders,
             round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM orders o
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1 AND ${N_DATES}
      GROUP BY 1 ORDER BY 1 LIMIT 120`,
    flat: `
      SELECT to_char(order_date, 'YYYY-MM') AS month,
             count(DISTINCT order_id)::int AS orders,
             round(sum(quantity * product_price), 2)::float8 AS revenue
      FROM staging.flat_sales
      WHERE org_id = $1 AND ${F_DATES}
      GROUP BY 1 ORDER BY 1 LIMIT 120`,
  },

  top_products: {
    title: "Best-selling products by revenue",
    answers: "Use for 'what sells best', 'top products', 'which products bring in the most money'. Set limit for how many.",
    uses: ["from", "to", "limit"],
    columns: ["product", "category", "units", "revenue"],
    key: ["product"],
    normalized: `
      SELECT p.name AS product, c.name AS category,
             sum(oi.quantity)::int AS units,
             round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM order_items oi
      JOIN orders o     ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      JOIN products p   ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      JOIN categories c ON c.org_id = p.org_id  AND c.category_id = p.category_id
      WHERE oi.org_id = $1 AND ${N_DATES}
      GROUP BY p.product_id, p.name, c.name
      ORDER BY revenue DESC, product LIMIT $4`,
    flat: `
      SELECT product_name AS product, product_category AS category,
             sum(quantity)::int AS units,
             round(sum(quantity * product_price), 2)::float8 AS revenue
      FROM staging.flat_sales
      WHERE org_id = $1 AND ${F_DATES}
      GROUP BY product_name, product_category
      ORDER BY revenue DESC, product LIMIT $4`,
  },

  best_customers: {
    title: "Best customers by revenue",
    answers: "Use for 'who are our best customers', 'who bought the most'. Set limit for how many.",
    uses: ["from", "to", "limit"],
    columns: ["customer", "city", "orders", "revenue"],
    key: ["customer"],
    normalized: `
      SELECT c.name AS customer, c.city AS city,
             count(DISTINCT o.order_id)::int AS orders,
             round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM customers c
      JOIN orders o       ON o.org_id = c.org_id  AND o.customer_id = c.customer_id
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE c.org_id = $1 AND ${N_DATES}
      GROUP BY c.customer_id, c.name, c.city
      ORDER BY revenue DESC, customer LIMIT $4`,
    flat: `
      SELECT customer_name AS customer,
             string_agg(DISTINCT customer_city, ' / ' ORDER BY customer_city) AS city,
             count(DISTINCT order_id)::int AS orders,
             round(sum(quantity * product_price), 2)::float8 AS revenue
      FROM staging.flat_sales
      WHERE org_id = $1 AND ${F_DATES}
      GROUP BY customer_name
      ORDER BY revenue DESC, customer LIMIT $4`,
  },

  revenue_by_category: {
    title: "Revenue by product category",
    answers: "Use for 'which categories sell best', 'revenue split by category'.",
    uses: ["from", "to"],
    columns: ["category", "units", "revenue"],
    key: ["category"],
    normalized: `
      SELECT c.name AS category,
             sum(oi.quantity)::int AS units,
             round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM order_items oi
      JOIN orders o     ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      JOIN products p   ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      JOIN categories c ON c.org_id = p.org_id  AND c.category_id = p.category_id
      WHERE oi.org_id = $1 AND ${N_DATES}
      GROUP BY c.category_id, c.name
      ORDER BY revenue DESC, category LIMIT 50`,
    flat: `
      SELECT product_category AS category,
             sum(quantity)::int AS units,
             round(sum(quantity * product_price), 2)::float8 AS revenue
      FROM staging.flat_sales
      WHERE org_id = $1 AND ${F_DATES}
      GROUP BY product_category
      ORDER BY revenue DESC, category LIMIT 50`,
  },

  revenue_by_city: {
    title: "Revenue by customer city",
    answers: "Use for 'where do our sales come from', 'which cities buy the most'.",
    uses: ["from", "to"],
    columns: ["city", "customers", "orders", "revenue"],
    key: ["city"],
    normalized: `
      SELECT c.city AS city,
             count(DISTINCT c.customer_id)::int AS customers,
             count(DISTINCT o.order_id)::int AS orders,
             round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
      FROM customers c
      JOIN orders o       ON o.org_id = c.org_id  AND o.customer_id = c.customer_id
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE c.org_id = $1 AND ${N_DATES}
      GROUP BY c.city
      ORDER BY revenue DESC, city LIMIT 50`,
    flat: `
      SELECT customer_city AS city,
             count(DISTINCT customer_name)::int AS customers,
             count(DISTINCT order_id)::int AS orders,
             round(sum(quantity * product_price), 2)::float8 AS revenue
      FROM staging.flat_sales
      WHERE org_id = $1 AND ${F_DATES}
      GROUP BY customer_city
      ORDER BY revenue DESC, city LIMIT 50`,
  },

  customers_by_city: {
    title: "How many customers live in each city",
    answers: "Use for 'how many customers do we have', 'where are our customers'. It ignores dates.",
    uses: [],
    columns: ["city", "customers"],
    key: ["city"],
    normalized: `
      SELECT city, count(*)::int AS customers
      FROM customers WHERE org_id = $1
      GROUP BY city ORDER BY customers DESC, city LIMIT 50`,
    flat: `
      SELECT customer_city AS city, count(DISTINCT customer_name)::int AS customers
      FROM staging.flat_sales WHERE org_id = $1
      GROUP BY customer_city ORDER BY customers DESC, city LIMIT 50`,
  },

  average_order_value: {
    title: "Average value of an order",
    answers: "Use for 'what is a typical order worth', 'average basket size'. Returns one row.",
    uses: ["from", "to"],
    columns: ["scope", "orders", "revenue", "average_order_value"],
    key: ["scope"],
    normalized: `
      SELECT 'all orders' AS scope,
             count(*)::int AS orders,
             round(sum(total), 2)::float8 AS revenue,
             round(avg(total), 2)::float8 AS average_order_value
      FROM (
        SELECT o.order_id, sum(oi.quantity * oi.unit_price) AS total
        FROM orders o
        JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
        WHERE o.org_id = $1 AND ${N_DATES}
        GROUP BY o.order_id
      ) per_order`,
    flat: `
      SELECT 'all orders' AS scope,
             count(*)::int AS orders,
             round(sum(total), 2)::float8 AS revenue,
             round(avg(total), 2)::float8 AS average_order_value
      FROM (
        SELECT order_id, sum(quantity * product_price) AS total
        FROM staging.flat_sales
        WHERE org_id = $1 AND ${F_DATES}
        GROUP BY order_id
      ) per_order`,
  },

  largest_orders: {
    title: "The biggest orders by value",
    answers: "Use for 'what were our biggest orders', 'largest sales'. Set limit for how many.",
    uses: ["from", "to", "limit"],
    columns: ["order_id", "order_date", "customer", "items", "total"],
    key: ["order_id"],
    normalized: `
      SELECT o.order_id, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, c.name AS customer,
             count(*)::int AS items,
             round(sum(oi.quantity * oi.unit_price), 2)::float8 AS total
      FROM orders o
      JOIN customers c    ON c.org_id = o.org_id  AND c.customer_id = o.customer_id
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1 AND ${N_DATES}
      GROUP BY o.order_id, o.order_date, c.name
      ORDER BY total DESC, o.order_id LIMIT $4`,
    flat: `
      SELECT order_id, to_char(order_date, 'YYYY-MM-DD') AS order_date, customer_name AS customer,
             count(*)::int AS items,
             round(sum(quantity * product_price), 2)::float8 AS total
      FROM staging.flat_sales
      WHERE org_id = $1 AND ${F_DATES}
      GROUP BY order_id, order_date, customer_name
      ORDER BY total DESC, order_id LIMIT $4`,
  },

  recent_orders: {
    title: "The most recent orders",
    answers: "Use for 'what came in lately', 'latest orders'. Set limit for how many.",
    uses: ["from", "to", "limit"],
    columns: ["order_id", "order_date", "customer", "items", "total"],
    key: ["order_id"],
    normalized: `
      SELECT o.order_id, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, c.name AS customer,
             count(*)::int AS items,
             round(sum(oi.quantity * oi.unit_price), 2)::float8 AS total
      FROM orders o
      JOIN customers c    ON c.org_id = o.org_id  AND c.customer_id = o.customer_id
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1 AND ${N_DATES}
      GROUP BY o.order_id, o.order_date, c.name
      ORDER BY o.order_date DESC, o.order_id DESC LIMIT $4`,
    flat: `
      SELECT order_id, to_char(order_date, 'YYYY-MM-DD') AS order_date, customer_name AS customer,
             count(*)::int AS items,
             round(sum(quantity * product_price), 2)::float8 AS total
      FROM staging.flat_sales
      WHERE org_id = $1 AND ${F_DATES}
      GROUP BY order_id, order_date, customer_name
      ORDER BY order_date DESC, order_id DESC LIMIT $4`,
  },

  price_changes: {
    title: "Products whose price changed",
    answers:
      "Use for 'did any prices change', 'which products were sold at different prices'. Compares today's catalog price with the lowest and highest price actually charged. It ignores dates.",
    uses: [],
    columns: ["product", "list_price", "lowest_charged", "highest_charged", "lines"],
    key: ["product"],
    normalized: `
      SELECT p.name AS product,
             p.list_price::float8 AS list_price,
             min(oi.unit_price)::float8 AS lowest_charged,
             max(oi.unit_price)::float8 AS highest_charged,
             count(*)::int AS lines
      FROM products p
      JOIN order_items oi ON oi.org_id = p.org_id AND oi.product_id = p.product_id
      WHERE p.org_id = $1
      GROUP BY p.product_id, p.name, p.list_price
      HAVING min(oi.unit_price) <> max(oi.unit_price) OR p.list_price <> max(oi.unit_price)
      ORDER BY p.name LIMIT 50`,
    flat: `
      SELECT product_name AS product,
             (array_agg(product_price ORDER BY order_date DESC, order_id DESC))[1]::float8 AS list_price,
             min(product_price)::float8 AS lowest_charged,
             max(product_price)::float8 AS highest_charged,
             count(*)::int AS lines
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY product_name
      HAVING min(product_price) <> max(product_price)
      ORDER BY product LIMIT 50`,
  },
};

// The values for the placeholders: the company first, then each filter the
// question uses, in order. A filter the caller did not set is NULL.
export function valuesFor(question: Question, orgId: string, filters: Filters): (string | number | null)[] {
  return [orgId, ...question.uses.map((name) => (name === "limit" ? filters.limit : (filters[name] ?? null)))];
}

export async function runQuestion(
  client: Client,
  id: QuestionId,
  design: "normalized" | "flat",
  orgId: string,
  filters: Filters,
): Promise<Row[]> {
  const question = QUESTIONS[id];
  const result = await client.query(question[design], valuesFor(question, orgId, filters));
  return result.rows as Row[];
}
