import type { Client } from "pg";
import { passageEmbeddingText, toVectorLiteral } from "../embedding-core.ts";
import type { Passage } from "./split.ts";

// The queries behind search_sales_policy and add_policy_document. Like every
// query in src/sales, they are FIXED SQL: the question reaches Postgres as a
// bound vector, never as SQL text, and every query filters by the caller's
// company ($1, from the verified identity) on top of row-level security.
//
// They take a client from forTenant (src/db.ts); this file never opens one.

export interface PassageHit {
  document_id: string;
  title: string;
  line: number;
  content: string;
  // 1 minus the cosine distance: 1 is the same direction, 0 is unrelated.
  similarity: number;
}

// The nearest passages of the company's own documents, nearest first.
export async function nearestPassages(client: Client, orgId: string, question: number[], limit: number): Promise<PassageHit[]> {
  // With an HNSW index and a company filter, Postgres could stop after the index's
  // first candidates and find too few of THIS company's rows. The iterative scan
  // keeps going until the LIMIT is filled (pgvector 0.8 and later). `true` makes
  // it last for this transaction only, like the company setting.
  await client.query("SET LOCAL hnsw.iterative_scan = strict_order");
  const { rows } = await client.query<PassageHit>(
    `SELECT n.document_id, d.title, n.line, n.content, n.similarity
       FROM (
         SELECT p.org_id, p.document_id, p.line, p.content,
                1 - (p.embedding <=> $2::vector) AS similarity
           FROM policy_passages p
          WHERE p.org_id = $1
          ORDER BY p.embedding <=> $2::vector
          LIMIT $3
       ) n
       JOIN policy_documents d ON d.org_id = n.org_id AND d.document_id = n.document_id
      WHERE d.org_id = $1
      ORDER BY n.similarity DESC, n.document_id, n.line`,
    [orgId, toVectorLiteral(question), limit],
  );
  return rows.map((row) => ({ ...row, similarity: Number(row.similarity) }));
}

// Replaces one document of the company: its old passages go, the new ones are
// stored, and either everything happens or nothing does (the caller's transaction).
// `vectors[i]` is the embedding of `passages[i]`, made before the transaction
// opened so the database connection is not held while Workers AI works.
export async function replaceDocument(
  client: Client,
  orgId: string,
  userId: string,
  document: { documentId: string; title: string },
  passages: Passage[],
  vectors: number[][],
): Promise<{ replaced: boolean }> {
  const existing = await client.query("SELECT 1 FROM policy_documents WHERE org_id = $1 AND document_id = $2", [orgId, document.documentId]);
  // Passages go with the document (ON DELETE CASCADE).
  await client.query("DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2", [orgId, document.documentId]);
  await client.query("INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, $2, $3, $4)", [
    orgId,
    document.documentId,
    document.title,
    userId,
  ]);
  for (let i = 0; i < passages.length; i++) {
    await client.query(
      "INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, $2, $3, $4, $5::vector)",
      [orgId, document.documentId, passages[i].line, passages[i].content, toVectorLiteral(vectors[i])],
    );
  }
  return { replaced: (existing.rowCount ?? 0) > 0 };
}

// What gets embedded for each passage of a document (title in front, see embedding-core.ts).
export function textsToEmbed(title: string, passages: Passage[]): string[] {
  return passages.map((passage) => passageEmbeddingText(title, passage.content));
}
