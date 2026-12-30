import type { Client } from "pg";
import { toVectorLiteral } from "../embedding-core.ts";

// The query behind find_products: products of the company whose DESCRIPTION is
// closest in meaning to what the user asked for. Fixed SQL, company filter on top
// of row-level security, like src/search/policies.ts.

export interface ProductHit {
  product_id: number;
  name: string;
  category: string;
  list_price: number;
  description: string;
  similarity: number;
}

export async function nearestProducts(client: Client, orgId: string, question: number[], limit: number): Promise<ProductHit[]> {
  await client.query("SET LOCAL hnsw.iterative_scan = strict_order");
  const { rows } = await client.query(
    `SELECT n.product_id, n.name, c.name AS category, n.list_price, n.description, n.similarity
       FROM (
         SELECT p.org_id, p.product_id, p.category_id, p.name, p.list_price, p.description,
                1 - (p.description_embedding <=> $2::vector) AS similarity
           FROM products p
          WHERE p.org_id = $1 AND p.description_embedding IS NOT NULL
          ORDER BY p.description_embedding <=> $2::vector
          LIMIT $3
       ) n
       JOIN categories c ON c.org_id = n.org_id AND c.category_id = n.category_id
      WHERE c.org_id = $1
      ORDER BY n.similarity DESC, n.product_id`,
    [orgId, toVectorLiteral(question), limit],
  );
  return rows.map((row) => ({
    product_id: row.product_id,
    name: row.name,
    category: row.category,
    list_price: Number(row.list_price),
    description: row.description,
    similarity: Number(row.similarity),
  }));
}
