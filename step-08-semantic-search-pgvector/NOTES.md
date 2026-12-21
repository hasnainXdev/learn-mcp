https://learn-mcp-step-08.mcp-apps.workers.dev/mcp

# Step 08 notes: search by meaning with pgvector

## What I built

<!-- Rewrite this in your own words. Facts to draw on: -->
- Migration `0011` enables pgvector and adds `policy_documents`, `policy_passages` (one row per rule: document, line, text, `embedding vector(1024)`) and `products.description` / `description_embedding`, all under forced row-level security with the company in every key. Migration `0012` adds HNSW indexes.
- `search_sales_policy` returns up to three passages with document, line and similarity, or `abstained: true`. `find_products` searches product descriptions. `add_policy_document` (admin only) splits a document into one passage per numbered rule and replaces the old version in one transaction.
- Questions and passages are embedded with the same model, `@cf/baai/bge-m3` on Workers AI (1,024 numbers, checked on every call). Tests and CI use a deterministic test embedder (`EMBEDDER=test`).
- `evals/retrieval.json` has twelve questions, six per company. `npm run eval:retrieval` (real model) and `npm run eval:retrieval:ci` (test embedder) report found-in-the-top-three and abstentions, and `test/retrieval-eval.test.ts` fails the build if the test-embedder numbers drop.

## Choices I made

<!-- One or two sentences each, in your words: why the title is put in front of each passage before embedding, why the search abstains below a threshold, why the question is embedded before the transaction opens, why search by words was or was not added. -->

## Retrieval results

- Test embedder (CI), threshold 0.20: found in the top three **10 of 10**, abstained **2 of 2**.
- Real model (`bge-m3`), threshold **0.56**: found **12 of 12**, abstained **4 of 4**. I first set 0.60 from a neat 12-question set (weakest correct 0.71, best off-topic 0.49). Then a real chat question, "A customer opened a bag of tea and wants to send it back, what do we do?", scored exactly 0.600 on the right rule and was refused. I added that question and three more casual ones to the set. Measured over 12 off-topic and 8 casual on-topic questions, the best off-topic score is 0.53 and the weakest correct answer is 0.598, so 0.56 sits in that gap. At 0.60 the tea question is lost (11 of 12); at 0.50 only 2 of 4 off-topic questions abstain. Lesson: tune the threshold on questions written the way people actually talk, and leave a margin on both sides. The test embedder (word hashing) finds 10 of 12 because it cannot link "bag of tea" to the tea rule; that is expected and only the real eval measures meaning.
- Search by words for product codes: <!-- try three product-code questions; say whether it helped. Add hybrid search only if the question set shows it does. -->

## Indexes and cost

- Measured on a throwaway Postgres (Docker, pgvector): with 30 passages Postgres scans them all, exactly, in a few milliseconds. With **12,030 passages across 40 companies and an HNSW index**, the plan for one company's search still did **not** use the vector index: it read that company's rows through the `(org_id, ...)` primary key and sorted them exactly. The HNSW index only starts to matter when ONE company has tens of thousands of passages.
- The index is not free: at 12,000 vectors of 1,024 numbers the HNSW index was **94 MB** against **64 MB** for the table, and took 15 seconds to build. Because the company filter is applied after an HNSW scan, the search turns on `hnsw.iterative_scan` so a big table cannot return too few rows for one company.
- Storage: a 1,024-number vector is about 4 KB, so 1,000 passages is about 4 MB, plus the index. Workers AI `bge-m3` costs $0.0118 per million input tokens (the pricing page); embedding 1,000 short passages is about 40,000 tokens, which is a twentieth of a cent. Asking a question embeds only the question.

## Deviations from the usual step setup

- `compatibility_date` is `2026-12-06`, not today (2026-12-11): the pinned `wrangler 4.170.0` ships a workerd that refuses any date after 2026-12-06 and will not start.
- Tests use the Docker image `pgvector/pgvector:pg16` (plain `postgres:16-alpine` has no pgvector). The test setup installs the extension itself, because pgvector needs a superuser; on Neon the project owner can run `CREATE EXTENSION`.

## How to run it

```bash
npm install
npm run dev
npm test
npm run eval:retrieval:ci
npm run deploy
```

The checks I ran on the deployed server, and what came back:

<!-- Fill in from your Claude and ChatGPT sessions: a policy question in your own words, a question the policies don't answer (it must abstain), a product search by meaning, and the same question asked by each company getting each company's own rule. -->

## Reflection

<!-- Three lines, in your own words. -->
- What I learned: i learned how semantic search work, and what it do when something was not found
- What was hard and how I got past it: the hard part was testing on chatgpt which was adding some bluff
- What I will learn next on my own: i will learn generative UI mcp apps
