import { env } from "cloudflare:workers";
import {
  checkVectors,
  EMBED_BATCH_SIZE,
  EMBEDDING_MODEL,
  REAL_SIMILARITY_THRESHOLD,
  TEST_SIMILARITY_THRESHOLD,
  testEmbed,
} from "./embedding-core";

// Turns text into embeddings for the Worker: through the AI binding (Workers AI,
// @cf/baai/bge-m3) in production, or the deterministic test embedder when
// EMBEDDER is "test" (unit tests and CI: no network, no Cloudflare login).
//
// Every vector is checked to have exactly 1,024 numbers before it is used.

export function usingTestEmbedder(): boolean {
  return (env as unknown as { EMBEDDER?: string }).EMBEDDER === "test";
}

export function similarityThreshold(): number {
  return usingTestEmbedder() ? TEST_SIMILARITY_THRESHOLD : REAL_SIMILARITY_THRESHOLD;
}

export async function embed(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (usingTestEmbedder()) return checkVectors(texts.map(testEmbed), texts.length);

  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH_SIZE) {
    const batch = texts.slice(i, i + EMBED_BATCH_SIZE);
    const response = (await env.AI.run(EMBEDDING_MODEL, { text: batch })) as { data?: unknown };
    vectors.push(...checkVectors(response.data, batch.length));
  }
  return vectors;
}
