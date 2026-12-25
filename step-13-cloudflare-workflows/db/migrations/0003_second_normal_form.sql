-- 0003_second_normal_form.sql
--
-- THE RULE (2NF): the table is in 1NF, and when the key has several columns,
-- every other column depends on the WHOLE key, not on part of it.
--
-- WHAT BREAKS IT: staging.sales_1nf has the key (order_id, line_no). The
-- columns order_date, customer_name, customer_email and customer_city depend
-- on order_id alone: once you know the order, you know them, whatever the
-- line number. They are repeated on every line of the order (one order with
-- five lines holds five copies), which is how the update anomaly started:
-- change a customer's city on one line and the order disagrees with itself.
--
-- THE FIX: split by what each column depends on.
--   staging.orders_2nf       one row per order   -> order facts and customer details
--   staging.order_lines_2nf  one row per line    -> product and quantity
-- Each table's columns now depend on its whole key (here the key is a single
-- column, order_id, in the first table). The lines point back to their order
-- with a foreign key.

CREATE TABLE staging.orders_2nf (
  order_id       integer PRIMARY KEY,
  order_date     date    NOT NULL,
  customer_name  text    NOT NULL,
  customer_email text    NOT NULL,
  customer_city  text    NOT NULL
);

INSERT INTO staging.orders_2nf
SELECT DISTINCT order_id, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf;
-- The primary key above is also the check: if two lines of one order disagreed
-- about the order date or the customer, this INSERT would not have produced
-- one row per order and the migration would have failed on the duplicate key.

CREATE TABLE staging.order_lines_2nf (
  order_id         integer       NOT NULL REFERENCES staging.orders_2nf (order_id),
  line_no          integer       NOT NULL,
  product_name     text          NOT NULL,
  product_category text          NOT NULL,
  product_price    numeric(10,2) NOT NULL,
  quantity         integer       NOT NULL,
  PRIMARY KEY (order_id, line_no)
);

INSERT INTO staging.order_lines_2nf
SELECT order_id, line_no, product_name, product_category, product_price, quantity
FROM staging.sales_1nf;
