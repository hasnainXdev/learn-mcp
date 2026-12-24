https://learn-mcp-step-12.codewithhasnainbro.workers.dev/mcp

# Step 12 notes: Background work with Queues

## What I built

<!-- Rewrite this in your own words. Facts to draw on: -->
- `bulk_import_orders` takes CSV text (header `customer_name,product_name,quantity` and optional `order_date`), checks the header and size (200,000 characters, 2,000 rows), records an `imports` row in Neon, puts the rows on the `learn-mcp-step-12-order-imports` queue 50 to a message, each wrapped in the tenant envelope (company, person, request) from the verified token, and returns an import id straight away.
- The Worker's `queue()` handler (`src/index.ts`, `src/imports/consumer.ts`) is the consumer. For each message it checks that the import belongs to that company and to the person named in the envelope, re-reads that person's membership in D1 right before writing, then creates one order per valid row with the same `createOrder` code as `create_order`, through `forEnvelope` in `src/db.ts` (so row-level security applies).
- Idempotent: every row's outcome goes in `import_rows` (company, import, row number) in the same transaction as its order, and an advisory lock serialises an import's batches. A repeated or simultaneous delivery finds the row recorded and skips it.
- Retries: a thrown error (database unavailable) retries the message with a growing delay (10 s, 20 s, 40 s ... up to 5 minutes); after 3 retries Cloudflare moves it to `learn-mcp-step-12-order-imports-dlq`. A bad row is not a retry: it is saved as a failed row with its reason. A malformed message is dropped.
- A consumer for the dead-letter queue marks that message's rows failed ("Gave up after repeated failures..."), so an import whose messages ran out of retries still finishes.
- `get_import_status` reports rows done, rows failed, whether it is finished, the first 10 failed rows and the most common reasons, for the signed-in person's own imports only.
- Migration `0015` adds `imports` and `import_rows`, under forced row-level security like every business table.

## Choices I made

<!-- One or two sentences each, in your words: why a queue and not one big tool call, why one queue per step, why the consumer re-checks the person's membership, why a bad row is recorded instead of retried. -->

## What I found while building it

- At-least-once delivery means the same batch can arrive twice, or two copies at once. `test/imports.test.ts` delivers a message three times in parallel and checks that there is still exactly one order per row.
- Authority at run time: a test removes a member after batch 1 and delivers batches 2 and 3. They are refused, the import is marked refused with a reason, and no more orders are saved.
- The queue and the dead-letter queue are two separate names with the step number in them, so a later step that copies this config cannot take this step's messages.

## Looking ahead: file uploads

Today the CSV travels as text inside the tool call, so it passes through the model's context and has to stay small (hence the 200,000 character limit). With MCP's File Uploads extension (an experimental draft), `bulk_import_orders` would instead return an upload target, for example a pre-signed URL for Cloudflare R2 under a key starting `org:<orgId>:`, and the client would send the file straight there. The tool would then take the R2 key from a completion call, and the producer would read and split the file in the Worker. The limits would move from characters to megabytes, and the model would never see the rows.

## Deviations from the usual step setup

- `compatibility_date` stays at `2026-12-06`: the pinned workerd (wrangler 4.170.0) refuses anything later (same as steps 8 to 11).
- Step 12 runs on the second Cloudflare account (workers.dev subdomain `codewithhasnainbro`), like step 11, because the first account reached its limit of 10 Hyperdrive configs.

## Reflection

<!-- Three lines, in your own words: what I learned, what was hard and how I got past it, what I will learn next on my own. -->
