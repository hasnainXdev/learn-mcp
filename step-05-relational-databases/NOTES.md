# Step 05 notes

**Live `/mcp` URL:** https://learn-mcp-step-05.mcp-apps.workers.dev/mcp

This file records how the sales data went from one flat spreadsheet to a third-normal-form design in Neon. Every number below comes from the migrations in `db/migrations/` and is checked by the tests in `test/normal-forms.test.ts`, `test/schema.test.ts` and `test/seed.test.ts`.

## The starting point: one flat spreadsheet (migration 0001)

`staging.flat_sales` has one row per order line, 239 rows on 120 orders, from 8 December 2025 to 24 November 2026. Every row repeats the customer's name, email and city and the product's name, category and price.

| Anomaly | What happens in the flat table |
| --- | --- |
| **Update** | Asha Traders has 24 rows, each with her city. Moving her to Sukkur means changing all 24. Updating only her newest order left 22 rows `Lahore` and 2 `Sukkur`. Zainab Mart already shows it: 13 rows `Lahore` up to June, 14 rows `Islamabad` after, and nothing says which is right. |
| **Insert** | A new product (Green Tea 250g) cannot be recorded until someone orders it: `order_id` is part of the key and cannot be empty. The workaround (a made-up order and customer) leaves 13 customers and 121 orders instead of 12 and 120. |
| **Delete** | Hira Boutique and the Desk Lamp each appear on one order. Deleting those orders deleted the only record that Hira exists and that a Desk Lamp costs 18.00. |

## First normal form (migration 0002)

**The rule.** Every cell holds one value, and no group of values repeats inside a row.

**What breaks it.** `product_name`, `product_category` and `product_price` in five rows (orders 1012, 1029, 1055, 1088 and 1104). For example `Sugar 1kg, Black Tea 500g` has one price and the category `Grocery, Beverages`. You cannot count how often Sugar sold without picking the cell apart.

**The fix.** `staging.sales_1nf`: one product per row. Each part of a bundle becomes its own line, with that product's own category and price taken from its single-product rows. The migration checks that the parts add up to the bundle price and stops if they don't. Result: 239 lines become 244, and the total money is unchanged (7,275.30).

## Second normal form (migration 0003)

**The rule.** The table is in 1NF, and when the key has several columns, every other column depends on the whole key.

**What breaks it.** The key of `sales_1nf` is `(order_id, line_no)`. `order_date`, `customer_name`, `customer_email` and `customer_city` depend on `order_id` alone: once you know the order you know them, whatever the line. They are copied onto every line, 244 lines for 120 orders (124 copies too many).

**The fix.** Two tables, split by what each column depends on:

- `staging.orders_2nf`: one row per order (120 rows) with the date and the customer details.
- `staging.order_lines_2nf`: one row per line (244 rows) with the product and the quantity, pointing to its order by a foreign key.

## Third normal form (migrations 0004 and 0005)

**The rule.** The table is in 2NF, and no column depends on another column that is not the key: the key, the whole key, and nothing but the key.

**What breaks it.** In `orders_2nf`, `customer_name` and `customer_city` depend on `customer_email`, not on `order_id`, so they are copied onto each of a customer's orders. In `order_lines_2nf`, `product_category` and `product_price` depend on `product_name`, not on the line. The category name is a fact about the category.

**The fix.** One table per thing, linked by keys:

- `customers` (12 rows), `categories` (5), `products` (16), `orders` (120), `order_items` (244).
- Where a fact had two values, one must win. Zainab Mart had two cities; the city on the **newest order** wins (Islamabad), because that is where the customer is now.
- The demo company keeps exactly the money of the spreadsheet. Migration 0005 stops and rolls back if the lines or the total differ.

Now each fact is stored once: change a customer's city in one row, add a product before anyone orders it, or delete an order without forgetting the customer.

### The copy we keep on purpose: `order_items.unit_price`

`unit_price` repeats the product's price, which looks like exactly the copying 3NF removes. It stays, deliberately. `products.list_price` is **today's catalog price** and changes (Cooking Oil went from 3.20 to 3.60 on 1 September, so its list price is now 3.60). `unit_price` is **what was charged on that sale**, a fact about the sale that must never change afterwards. If order lines took their price from the catalog, raising a price would quietly rewrite last year's revenue. The test shows both at once: Cooking Oil's list price is 3.60 while its sales were charged 3.20 and 3.60.

### The company in every key (book lesson 19.7)

Every table has `org_id`, the company from sign-in (step 4), as the first column of its primary key, and every foreign key carries it:

- `customers (org_id, customer_id)`, `categories (org_id, category_id)`, `products (org_id, product_id)`, `orders (org_id, order_id)`, `order_items (org_id, order_id, line_no)`.
- `FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)`, and the same shape for the others, so an order can only point at a customer of its own company. Postgres refuses the rest, whatever the application code does. The tests try an order for another company's customer and a line for another company's product, and both fail.
- `UNIQUE (org_id, email)` and `UNIQUE (org_id, name)`: two companies can each have a customer with the same email, and the same order number.
- Constraints: `NOT NULL` everywhere, `CHECK` on prices (`>= 0`), quantity (`> 0`), line number, blank names, an `@` in emails and the shape of `org_id`.
- Row-level security (the database hiding other companies' rows by itself) comes in step 6. Until then, every query adds `WHERE org_id = $1`.

## Entity relationship diagram

```mermaid
erDiagram
  customers  ||--o{ orders      : "places"
  orders     ||--|{ order_items : "has lines"
  products   ||--o{ order_items : "is sold on"
  categories ||--o{ products    : "groups"

  customers {
    text org_id PK
    int customer_id PK
    text name
    text email "unique per company"
    text city
  }
  categories {
    text org_id PK
    int category_id PK
    text name "unique per company"
  }
  products {
    text org_id PK
    int product_id PK
    int category_id FK
    text name "unique per company"
    numeric list_price "today's catalog price"
  }
  orders {
    text org_id PK
    int order_id PK
    int customer_id FK
    date order_date
  }
  order_items {
    text org_id PK
    int order_id PK
    int line_no PK
    int product_id FK
    int quantity
    numeric unit_price "price charged on this sale"
  }
```

Every foreign key also includes `org_id` (not drawn, to keep the diagram readable).

## Seeding your own company

Migration 0005 loads the sample year into a demo company, `demo-stockroom`, which nobody signs in to. To see data when you sign in, copy it into your own company:

1. Sign in to the server once, so your company exists, and find its id (the sign-in data is in D1):

   ```bash
   npx wrangler d1 execute learn-mcp-step-05-auth --remote --command "SELECT id, name FROM organization"
   ```

   (Use `--local` instead of `--remote` for the server running under `npm run dev`; those companies are different.)

2. Copy the demo data into it. The command decides which Neon branch gets the rows, so use the one the server you are signing in to reads:

   ```bash
   npm run db:seed:step -- <your company id>   # the deployed server (the step-05 branch, from .env.step-05)
   npm run db:seed -- <your company id>        # the server under `npm run dev` (the dev branch, from .dev.vars)
   ```

   The company id is the `id` column of the `organization` table, not the database id that `wrangler d1 list` shows.

The script copies by name, so your company gets its own ids, and it keeps the order numbers. It copies your company's own copy of the flat spreadsheet too (`staging.flat_sales`), which `compare_designs` needs. It refuses a company that already has sales data, so running it twice never doubles anything.

## The three read-only tools

All three run inside a read-only transaction (`readOnly` in `src/db.ts`), so the database itself refuses a write. They take the company from the verified token, never from an argument, and they never take SQL: the model picks a question by name and sets typed filters, and every value reaches Postgres as a bound parameter.

| Tool | Use it for |
| --- | --- |
| `describe_schema` | How the data is organised: tables, columns, primary and foreign keys, rules, and how many rows your company has in each. It reads Postgres's own catalog, so it cannot drift from the real schema. |
| `answer_business_question` | One of ten named questions, each a fixed query in `src/sales/questions.ts`: `monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `customers_by_city`, `average_order_value`, `largest_orders`, `recent_orders`, `price_changes`. Optional `from_date`, `to_date` and `limit`. |
| `compare_designs` | The same question against your company's flat spreadsheet and its normalized tables, with the rows that differ and the flaws of the flat design found in your data. |

What `compare_designs` finds in the demo data: `top_products` splits into four odd "products" that are really bundles (1NF), `best_customers` shows Zainab Mart with the city `Islamabad / Lahore` (update anomaly), `revenue_by_category` gets a made-up category `Grocery, Beverages`, and `monthly_revenue` is identical in both designs, which is also worth knowing: a flat table is not wrong everywhere.

## Decisions to check (a reviewer's list)

- **The flat spreadsheet belongs to a company too (migration 0006).** `staging.flat_sales` started as one shared sample with no `org_id`. A tool that read it would have shown the same rows to every company, so 0006 adds `org_id` to its key and gives the demo company's rows to `demo-stockroom`. Each company then has its own copy and `compare_designs` compares a company's spreadsheet with that same company's tables.
- **One snapshot per tool call.** `readOnly` uses `REPEATABLE READ`, so `compare_designs` never compares two answers taken at different moments.

- **Staging tables stay.** `staging.flat_sales`, `sales_1nf`, `orders_2nf` and `order_lines_2nf` are not dropped, so `compare_designs` (prompt 6) can run the same question against the flat table and the normalized ones.
- **The demo company's id is a fixed string**, `demo-stockroom`. It is not a real company in the sign-in database.
- **Identity columns** (`customer_id`, `category_id`, `product_id`) number rows across all companies, while order numbers are per company. The key is still `(org_id, id)`, so a row is only ever found together with its company.
- **Migrations are never edited after they run.** The runner stores each file's checksum and stops if an applied file changes. A correction goes in a new file.

## Reflection

_Write three lines in your own words: what you learned i learned that how we actually design a database schema properly avoiding headache later then how to actually make it merly per comapany data, what was hard and how you got past it nothing was hard i stretch for a bit then go in flow, and what you will learn next on your own i will learn how can we do the same thing in production_
