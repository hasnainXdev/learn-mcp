-- 0004_third_normal_form.sql
--
-- THE RULE (3NF): the table is in 2NF, and no column depends on another column
-- that is not the key. Every fact is stored once, in the table about the thing
-- it describes: "the key, the whole key, and nothing but the key".
--
-- WHAT BREAKS IT, in the 2NF tables:
--   staging.orders_2nf       customer_name and customer_city depend on
--                            customer_email, not on order_id. Ask "who is this
--                            customer?" and the answer does not change with the
--                            order, yet it is copied onto every order.
--   staging.order_lines_2nf  product_category and product_price depend on
--                            product_name, not on (order_id, line_no). Same
--                            copying, once for every line that sold the product.
--   and the category name is itself a fact about the category.
--
-- THE FIX: one table per thing, linked by keys.
--   customers   one row per customer        (name, email, city)
--   categories  one row per category        (name)
--   products    one row per product         (name, category, list_price)
--   orders      one row per order           (customer, date)
--   order_items one row per line on an order (product, quantity, unit_price)
-- This migration creates the empty tables. Migration 0005 fills them.
--
-- A COPY ON PURPOSE: order_items.unit_price repeats the product's price, which
-- looks like the copying 3NF removes. It is kept deliberately. products.list_price
-- is today's catalog price and changes over time (Cooking Oil went from 3.20 to
-- 3.60 on 1 September). unit_price is what was charged on THAT sale, a fact about
-- the sale that must never change afterwards. If the line took its price from the
-- catalog, raising the price would silently rewrite last year's revenue.
--
-- THE COMPANY IN EVERY KEY (book lesson 19.7): every row belongs to one company,
-- org_id (the company from sign-in, step 4). The company is the first column of
-- every primary key, and every foreign key carries it, so a row can only point at
-- a row of the SAME company: the database refuses an order for another company's
-- customer, whatever the application code does. UNIQUE constraints include the
-- company too, so two companies can each have a customer with the same email.
--
-- Row-level security, which makes the database itself hide other companies' rows,
-- comes in step 6. Until then every query adds WHERE org_id = $1.

CREATE TABLE customers (
  org_id      text    NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  customer_id integer GENERATED ALWAYS AS IDENTITY,
  name        text    NOT NULL CHECK (btrim(name) <> ''),
  email       text    NOT NULL CHECK (email LIKE '_%@_%'),
  city        text    NOT NULL CHECK (btrim(city) <> ''),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE categories (
  org_id      text    NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  category_id integer GENERATED ALWAYS AS IDENTITY,
  name        text    NOT NULL CHECK (btrim(name) <> ''),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE products (
  org_id      text          NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  product_id  integer       GENERATED ALWAYS AS IDENTITY,
  category_id integer       NOT NULL,
  name        text          NOT NULL CHECK (btrim(name) <> ''),
  -- Today's catalog price. What a sale was charged is order_items.unit_price.
  list_price  numeric(10,2) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
  org_id      text    NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  -- The order number, numbered separately by each company (not an identity).
  order_id    integer NOT NULL CHECK (order_id > 0),
  customer_id integer NOT NULL,
  order_date  date    NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
  org_id     text          NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  order_id   integer       NOT NULL,
  line_no    integer       NOT NULL CHECK (line_no > 0),
  product_id integer       NOT NULL,
  quantity   integer       NOT NULL CHECK (quantity > 0),
  -- The price charged on this sale: a copy on purpose (see above).
  unit_price numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id)   REFERENCES orders   (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- A foreign key does not get an index by itself, and every join and every
-- "orders of this customer" lookup would otherwise read the whole table.
CREATE INDEX products_category_idx ON products (org_id, category_id);
CREATE INDEX orders_customer_idx   ON orders (org_id, customer_id);
CREATE INDEX orders_date_idx       ON orders (org_id, order_date);
CREATE INDEX order_items_product_idx ON order_items (org_id, product_id);
