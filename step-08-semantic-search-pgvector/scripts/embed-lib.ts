import type { Client } from "pg";
import {
  checkVectors,
  EMBED_BATCH_SIZE,
  EMBEDDING_MODEL,
  productEmbeddingText,
  testEmbed,
  toVectorLiteral,
} from "../src/embedding-core.ts";
import { replaceDocument, textsToEmbed } from "../src/search/policies.ts";
import { splitPolicyDocument } from "../src/search/split.ts";
import { SET_TENANT_SQL } from "../src/tenant.ts";

// Loading policies and product descriptions with their embeddings, from the
// command line (npm run embed) and from the retrieval question set. The logic
// only: no files and no network of its own, so the tests run the same code.

export type EmbedFn = (texts: string[]) => Promise<number[][]>;

// No network, no model: for unit tests and CI. Same function the Worker uses
// when EMBEDDER=test (src/embedding-core.ts).
export const testEmbedder: EmbedFn = async (texts) => checkVectors(texts.map(testEmbed), texts.length);

// The real model, through Cloudflare's REST API, because this runs on your
// computer and not inside a Worker. The token is a Workers AI token, kept in a
// git-ignored file under a name Wrangler does not read (WORKERS_AI_API_TOKEN):
// Wrangler would also use a CLOUDFLARE_API_TOKEN it found, for deploys.
export function workersAiEmbedder(accountId: string, token: string): EmbedFn {
  return async (texts) => {
    const vectors: number[][] = [];
    for (let i = 0; i < texts.length; i += EMBED_BATCH_SIZE) {
      const batch = texts.slice(i, i + EMBED_BATCH_SIZE);
      const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${EMBEDDING_MODEL}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ text: batch }),
      });
      if (!response.ok) {
        throw new Error(`Workers AI answered ${response.status}. Check WORKERS_AI_API_TOKEN (it needs the Workers AI permission) and CLOUDFLARE_ACCOUNT_ID.`);
      }
      const body = (await response.json()) as { result?: { data?: unknown }; data?: unknown };
      vectors.push(...checkVectors(body.result?.data ?? body.data, batch.length));
    }
    return vectors;
  };
}

// EMBEDDER=test uses the test embedder; otherwise the real model, which needs
// CLOUDFLARE_ACCOUNT_ID and WORKERS_AI_API_TOKEN (see .dev.vars.example).
export function embedderFromEnv(env: NodeJS.ProcessEnv): { name: "test" | "real"; embed: EmbedFn } {
  if (env.EMBEDDER === "test") return { name: "test", embed: testEmbedder };
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const token = env.WORKERS_AI_API_TOKEN;
  if (!accountId || !token) {
    throw new Error("Set CLOUDFLARE_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .env.workers-ai (see .dev.vars.example), or run with EMBEDDER=test for the test embedder.");
  }
  return { name: "real", embed: workersAiEmbedder(accountId, token) };
}

export interface PolicyFile {
  // "discounts.md": the document id is the part before the dot.
  name: string;
  text: string;
}

export const documentIdOf = (fileName: string) => fileName.replace(/\.[^.]+$/, "").toLowerCase();

// The title is the first "# Heading"; without one, the file name.
export function titleOf(file: PolicyFile): string {
  return /^#\s+(.+)$/m.exec(file.text)?.[1].trim() ?? documentIdOf(file.name);
}

// Stores the files as the company's policy documents, replacing any with the same
// id. Embeds first (a network call), then writes everything in one transaction as
// the company, so row-level security applies to this script too.
export async function loadPolicies(client: Client, orgId: string, files: PolicyFile[], embed: EmbedFn, updatedBy = "embed-script"): Promise<{ documents: number; passages: number }> {
  const prepared = [];
  for (const file of files) {
    const passages = splitPolicyDocument(file.text);
    if (passages.length === 0) throw new Error(`${file.name} has no numbered rules, so there is nothing to store.`);
    const title = titleOf(file);
    prepared.push({ documentId: documentIdOf(file.name), title, passages, vectors: await embed(textsToEmbed(title, passages)) });
  }
  await client.query("BEGIN");
  try {
    await client.query(SET_TENANT_SQL, [orgId]);
    for (const doc of prepared) {
      await replaceDocument(client, orgId, updatedBy, { documentId: doc.documentId, title: doc.title }, doc.passages, doc.vectors);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
  return { documents: prepared.length, passages: prepared.reduce((n, d) => n + d.passages.length, 0) };
}

// Embeds the description of every product of the company that has one.
export async function embedProducts(client: Client, orgId: string, embed: EmbedFn): Promise<number> {
  await client.query("BEGIN");
  try {
    await client.query(SET_TENANT_SQL, [orgId]);
    const { rows } = await client.query<{ product_id: number; name: string; category: string; description: string }>(
      `SELECT p.product_id, p.name, c.name AS category, p.description
         FROM products p JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
        WHERE p.org_id = $1 AND p.description IS NOT NULL AND c.org_id = $1
        ORDER BY p.product_id`,
      [orgId],
    );
    const vectors = await embed(rows.map((r) => productEmbeddingText(r.name, r.category, r.description)));
    for (let i = 0; i < rows.length; i++) {
      await client.query("UPDATE products SET description_embedding = $3::vector WHERE org_id = $1 AND product_id = $2", [
        orgId,
        rows[i].product_id,
        toVectorLiteral(vectors[i]),
      ]);
    }
    await client.query("COMMIT");
    return rows.length;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}
