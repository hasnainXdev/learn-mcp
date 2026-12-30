import type { Client } from "pg";
import { nearestPassages } from "../src/search/policies.ts";
import { SET_TENANT_SQL } from "../src/tenant.ts";
import { loadPolicies, type EmbedFn, type PolicyFile } from "./embed-lib.ts";

// The retrieval question set (evals/retrieval.json): load each eval company's
// policies, ask every question the way the search tool does, and count how many
// found the right passage and how many abstained when they should. The logic
// only, so `npm run eval:retrieval` and the CI test run the same thing.

export interface EvalQuestion {
  id: string;
  company: string;
  question: string;
  // Questions that need real understanding of meaning (the word-hashing test embedder cannot answer them). CI skips them; `npm run eval:retrieval` runs them.
  realOnly?: boolean;
  expect: "abstain" | { document: string; line: number; contains?: string };
}

export interface EvalFile {
  companies: Record<string, string>;
  questions: EvalQuestion[];
}

export interface QuestionResult {
  id: string;
  question: string;
  expected: string;
  // The best similarity found for the question, whatever the threshold.
  best: number;
  // The top three passages' document:line and similarity, nearest first.
  top: { where: string; similarity: number; text: string }[];
  // For answerable questions: the expected passage is in the top three, above the threshold.
  found: boolean;
  // For off-topic questions: nothing reached the threshold.
  abstained: boolean;
}

export interface EvalReport {
  threshold: number;
  results: QuestionResult[];
  found: number;
  answerable: number;
  abstained: number;
  offTopic: number;
}

export type PolicySets = Record<string, PolicyFile[]>;

// Loads the policies of every eval company. `client` must be able to write them
// (the owner, or the connector).
export async function loadEvalCompanies(client: Client, file: EvalFile, sets: PolicySets, embed: EmbedFn): Promise<void> {
  for (const [orgId, setName] of Object.entries(file.companies)) {
    const files = sets[setName];
    if (!files) throw new Error(`The question set names the policy set "${setName}", which does not exist.`);
    await loadPolicies(client, orgId, files, embed);
  }
}

// What each question retrieves, with no threshold applied yet, so the same run
// can be scored at several thresholds.
export async function retrieve(client: Client, file: EvalFile, embed: EmbedFn): Promise<Map<string, { where: string; similarity: number; text: string }[]>> {
  const vectors = await embed(file.questions.map((q) => q.question));
  const out = new Map<string, { where: string; similarity: number; text: string }[]>();
  for (let i = 0; i < file.questions.length; i++) {
    const q = file.questions[i];
    // As the connector would run it: read-only, the company set for the transaction.
    await client.query("BEGIN READ ONLY");
    try {
      await client.query(SET_TENANT_SQL, [q.company]);
      const hits = await nearestPassages(client, q.company, vectors[i], 3);
      out.set(q.id, hits.map((h) => ({ where: `${h.document_id}:${h.line}`, similarity: h.similarity, text: h.content })));
    } finally {
      await client.query("ROLLBACK");
    }
  }
  return out;
}

export function score(file: EvalFile, retrieved: Awaited<ReturnType<typeof retrieve>>, threshold: number): EvalReport {
  const results: QuestionResult[] = file.questions.map((q) => {
    const top = retrieved.get(q.id) ?? [];
    const best = top[0]?.similarity ?? 0;
    if (q.expect === "abstain") {
      return { id: q.id, question: q.question, expected: "abstain", best, top, found: false, abstained: top.every((h) => h.similarity < threshold) };
    }
    const wanted = `${q.expect.document}:${q.expect.line}`;
    const { contains } = q.expect;
    const found = top.some((h) => h.where === wanted && h.similarity >= threshold && (contains === undefined || h.text.includes(contains)));
    return { id: q.id, question: q.question, expected: wanted, best, top, found, abstained: false };
  });
  const answerable = file.questions.filter((q) => q.expect !== "abstain").length;
  return {
    threshold,
    results,
    found: results.filter((r) => r.found).length,
    answerable,
    abstained: results.filter((r) => r.abstained).length,
    offTopic: file.questions.length - answerable,
  };
}
