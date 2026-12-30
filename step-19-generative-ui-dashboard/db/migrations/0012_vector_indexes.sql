-- Migration 0012: HNSW indexes for the two vector columns.
--
-- WHEN THEY MATTER. A search compares the question with every passage of the
-- company. With a few hundred passages Postgres scans them all in a few
-- milliseconds, exactly and without an index, and it correctly ignores an index
-- it does not need (check with EXPLAIN, see NOTES.md). HNSW starts to pay off
-- when a company has tens of thousands of passages. It is built now so the table
-- is ready, at the cost of some storage and slower writes.
--
-- WHAT IT COSTS. HNSW is approximate: it can miss the true nearest passage. And
-- the company filter (row-level security) is applied AFTER the index finds its
-- candidates, so on a big shared table a company's search could come back with
-- fewer rows than asked for. search_sales_policy therefore turns on pgvector's
-- iterative scan for its transaction (src/search/policies.ts), which keeps
-- scanning the index until it has enough rows that pass the filter.
--
-- vector_cosine_ops matches the <=> operator the searches use.

CREATE INDEX policy_passages_embedding_idx ON policy_passages USING hnsw (embedding vector_cosine_ops);
CREATE INDEX products_description_embedding_idx ON products USING hnsw (description_embedding vector_cosine_ops);
