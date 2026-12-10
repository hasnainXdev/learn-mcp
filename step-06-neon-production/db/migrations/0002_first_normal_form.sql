-- 0002_first_normal_form.sql
--
-- THE RULE (1NF): every cell holds one value, and no group of values repeats
-- inside a row. A row must also be findable by a key.
--
-- WHAT BREAKS IT: staging.flat_sales.product_name, product_category and
-- product_price. In five rows (orders 1012, 1029, 1055, 1088 and 1104) the
-- product_name cell holds two products ("Sugar 1kg, Black Tea 500g"), the
-- category cell can hold two categories, and one price covers the pair. You
-- cannot count how often Sugar sold, or total a category, without picking
-- those cells apart first.
--
-- THE FIX: one product per row. Each part of a bundle becomes its own order
-- line, with that product's own category and price, looked up from the
-- nearest single-product row of the same product. The bundle's price must be
-- the sum of its parts: the migration checks that and stops if it is not.
--
-- staging.flat_sales is left as it is, so the designs can be compared later.

CREATE TABLE staging.sales_1nf (
  order_id         integer       NOT NULL,
  line_no          integer       NOT NULL,
  order_date       date          NOT NULL,
  customer_name    text          NOT NULL,
  customer_email   text          NOT NULL,
  customer_city    text          NOT NULL,
  product_name     text          NOT NULL CHECK (product_name NOT LIKE '%,%'),
  product_category text          NOT NULL CHECK (product_category NOT LIKE '%,%'),
  product_price    numeric(10,2) NOT NULL,
  quantity         integer       NOT NULL,
  PRIMARY KEY (order_id, line_no)
);

-- Step 1: break every product_name cell into its parts. A row with one product
-- gives one part. A row with two gives two. original_line_no remembers which
-- spreadsheet line a part came from.
CREATE TEMP TABLE parts ON COMMIT DROP AS
SELECT
  f.order_id,
  f.line_no AS original_line_no,
  part.position,
  f.order_date,
  f.customer_name,
  f.customer_email,
  f.customer_city,
  btrim(part.name) AS product_name,
  -- The category and price of THAT product, taken from the single-product row
  -- nearest in time (a price can change during the year).
  known.product_category,
  known.product_price,
  f.quantity
FROM staging.flat_sales f
CROSS JOIN LATERAL unnest(string_to_array(f.product_name, ',')) WITH ORDINALITY AS part(name, position)
CROSS JOIN LATERAL (
  SELECT s.product_category, s.product_price
  FROM staging.flat_sales s
  WHERE s.product_name = btrim(part.name)
  ORDER BY abs(s.order_date - f.order_date), s.order_id
  LIMIT 1
) AS known;

-- Step 2: the check. For every spreadsheet line that held several products, the
-- parts must add up to the one price the line had. If not, stop here.
DO $$
DECLARE
  bad record;
BEGIN
  SELECT f.order_id, f.line_no, f.product_price AS line_price, sum(p.product_price) AS parts_total
    INTO bad
  FROM staging.flat_sales f
  JOIN parts p ON p.order_id = f.order_id AND p.original_line_no = f.line_no
  GROUP BY f.order_id, f.line_no, f.product_price
  HAVING f.product_price <> sum(p.product_price)
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Order % line %: the price % does not equal the sum of its products (%)',
      bad.order_id, bad.line_no, bad.line_price, bad.parts_total;
  END IF;
END $$;

-- Step 3: one product per row. Lines are numbered again, 1, 2, 3 ..., so each
-- part gets its own number.
INSERT INTO staging.sales_1nf
SELECT
  order_id,
  row_number() OVER (PARTITION BY order_id ORDER BY original_line_no, position),
  order_date, customer_name, customer_email, customer_city,
  product_name, product_category, product_price, quantity
FROM parts;
