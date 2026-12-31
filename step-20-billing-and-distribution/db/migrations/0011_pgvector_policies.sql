-- Migration 0011: search by meaning (book lessons 19.13 to 19.16).
--
-- Adds pgvector and the tables the search reads, in the SAME database and under
-- the SAME forced row-level security as every other business table. There is no
-- separate vector database: a company's passages are just more rows with its
-- org_id, so the policy that hides another company's orders hides its passages.
--
--   policy_documents  one row per document (discounts, returns, ...)
--   policy_passages   one row per rule, with the line it starts on and its
--                     embedding (1,024 numbers, the length bge-m3 returns)
--   products          gets a description and the embedding of that description
--
-- The vector length is fixed by the model. Postgres refuses a vector of any other
-- length, so a model change fails loudly instead of corrupting the search.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE policy_documents (
  org_id      text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  document_id text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  title       text        NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  -- The signed-in user who last loaded it, or "embed-script" for the command line.
  updated_by  text        NOT NULL,
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE policy_passages (
  org_id      text         NOT NULL,
  document_id text         NOT NULL,
  -- The line of the document the rule starts on: the citation.
  line        integer      NOT NULL CHECK (line >= 1),
  content     text         NOT NULL CHECK (length(content) BETWEEN 1 AND 1000),
  embedding   vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  -- Replacing a document removes its passages with it.
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Descriptions are plain sentences; their embeddings are filled by `npm run embed`.
ALTER TABLE products ADD COLUMN description text CHECK (description IS NULL OR length(description) <= 500);
ALTER TABLE products ADD COLUMN description_embedding vector(1024);

-- The two locks, exactly as migration 0008: forced row-level security, and a
-- policy with both USING and WITH CHECK.
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_documents
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_passages
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- add_policy_document replaces a document, so the connector may delete too. No
-- TRUNCATE (migration 0008 took it from the owner for every future table as well).
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO stockroom_app;

-- One plain sentence per sample product, for the demo company. The migration runs
-- as the owner, whom forced row-level security also applies to, so it sets the
-- company for this transaction first, as the Worker and the scripts do.
SELECT set_config('app.tenant_id', 'demo-stockroom', true);

UPDATE products p SET description = d.description
FROM (VALUES
  ('A4 Paper Ream',          'A 500-sheet ream of white A4 printer and copier paper for offices and schools.'),
  ('Ballpoint Pens 10-pack', 'Ten blue ballpoint pens for everyday writing at a desk or in a shop.'),
  ('Basmati Rice 5kg',       'A 5 kilogram bag of long-grain basmati rice for cooking biryani and pulao.'),
  ('Black Tea 500g',         'Loose black tea leaves in a 500 gram pack for brewing a hot cup of chai.'),
  ('Cooking Oil 1L',         'A one litre bottle of vegetable oil for frying and cooking.'),
  ('Desk Lamp',              'An adjustable LED lamp that lights a desk for reading and homework in the evening.'),
  ('Dish Soap 750ml',        'Liquid soap that cuts grease when washing plates, pots and cutlery by hand.'),
  ('Laundry Powder 2kg',     'A 2 kilogram box of detergent powder for washing clothes in a machine or by hand.'),
  ('Mineral Water 12-pack',  'Twelve bottles of still drinking water, handy for a shop fridge or an event.'),
  ('Orange Juice 1L',        'A one litre carton of orange juice, a cold drink for breakfast.'),
  ('Paper Towels 6-pack',    'Six rolls of absorbent kitchen paper for wiping up spills and drying hands.'),
  ('Red Lentils 1kg',        'One kilogram of split red lentils for making daal and soup.'),
  ('Shampoo 400ml',          'A 400 millilitre bottle of shampoo for washing hair.'),
  ('Sugar 1kg',              'One kilogram of white granulated sugar for tea, baking and sweets.'),
  ('Toothpaste 150g',        'A 150 gram tube of fluoride toothpaste for cleaning teeth.'),
  ('Wheat Flour 10kg',       'A 10 kilogram sack of wheat flour (atta) for making roti and bread.')
) AS d(name, description)
WHERE p.org_id = 'demo-stockroom' AND p.name = d.name;
