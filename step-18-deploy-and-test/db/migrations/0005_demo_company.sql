-- 0005_demo_company.sql
--
-- Loads the sample year into a demo company, "demo-stockroom", by moving the
-- data out of the 2NF tables into the 3NF tables. No real user belongs to this
-- company. It is the master copy: scripts/seed-company.ts copies it into your
-- own company so your signed-in account sees it.
--
-- Where a fact had two values, one has to win. A customer is in the 2NF data
-- with the city of each of their orders, and Zainab Mart has two. The city on
-- the customer's NEWEST order wins, because that is where they are now.

INSERT INTO categories (org_id, name)
SELECT DISTINCT 'demo-stockroom', product_category
FROM staging.order_lines_2nf
ORDER BY 2;

-- One row per customer, by email. DISTINCT ON keeps the first row of each
-- email in the sort order, and the sort puts the newest order first.
INSERT INTO customers (org_id, name, email, city)
SELECT DISTINCT ON (customer_email) 'demo-stockroom', customer_name, customer_email, customer_city
FROM staging.orders_2nf
ORDER BY customer_email, order_date DESC, order_id DESC;

-- One row per product. Its catalog price is the price on its newest sale.
INSERT INTO products (org_id, category_id, name, list_price)
SELECT DISTINCT ON (l.product_name)
  'demo-stockroom', c.category_id, l.product_name, l.product_price
FROM staging.order_lines_2nf l
JOIN staging.orders_2nf o ON o.order_id = l.order_id
JOIN categories c ON c.org_id = 'demo-stockroom' AND c.name = l.product_category
ORDER BY l.product_name, o.order_date DESC, o.order_id DESC;

INSERT INTO orders (org_id, order_id, customer_id, order_date)
SELECT 'demo-stockroom', o.order_id, c.customer_id, o.order_date
FROM staging.orders_2nf o
JOIN customers c ON c.org_id = 'demo-stockroom' AND c.email = o.customer_email;

-- The price on each line is copied as it was on that sale (unit_price).
INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
SELECT 'demo-stockroom', l.order_id, l.line_no, p.product_id, l.quantity, l.product_price
FROM staging.order_lines_2nf l
JOIN products p ON p.org_id = 'demo-stockroom' AND p.name = l.product_name;

-- Nothing may be lost on the way: same lines, and the same money, as the flat
-- spreadsheet. If not, the migration stops and is rolled back.
DO $$
DECLARE
  flat_lines integer;
  new_lines  integer;
  flat_total numeric;
  new_total  numeric;
BEGIN
  SELECT count(*), sum(product_price * quantity) INTO flat_lines, flat_total FROM staging.sales_1nf;
  SELECT count(*), sum(unit_price * quantity) INTO new_lines, new_total FROM order_items WHERE org_id = 'demo-stockroom';
  IF flat_lines <> new_lines OR flat_total <> new_total THEN
    RAISE EXCEPTION 'The 3NF data does not match the spreadsheet: % lines / % total, expected % / %',
      new_lines, new_total, flat_lines, flat_total;
  END IF;
END $$;
