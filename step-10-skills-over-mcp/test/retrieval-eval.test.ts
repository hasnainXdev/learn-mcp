import { describe, expect, it } from "vitest";
import evalFile from "../evals/retrieval.json";
import baselines from "../evals/retrieval-baseline.json";
import { testEmbedder, type PolicyFile } from "../scripts/embed-lib";
import { loadEvalCompanies, retrieve, score, type EvalFile, type PolicySets } from "../scripts/retrieval-eval-lib";
import { TEST_SIMILARITY_THRESHOLD } from "../src/embedding-core";
import { asTableOwner } from "./db-helpers";

// The retrieval question set as a test, with the test embedder: a change that
// breaks the split, the column, the query or the abstention fails the build.
// `npm run eval:retrieval` runs the same questions with the real model.

const raw = import.meta.glob<string>("../policies/*/*.md", { query: "?raw", import: "default", eager: true });
const sets: PolicySets = {};
for (const [path, text] of Object.entries(raw)) {
  const [, , set, name] = path.split("/");
  (sets[set] ??= []).push({ name, text } satisfies PolicyFile);
}
const full = evalFile as EvalFile;
// The test embedder only matches shared words, so skip the questions marked realOnly.
const file: EvalFile = { ...full, questions: full.questions.filter((q) => !q.realOnly) };

describe("retrieval question set (test embedder)", () => {
  it("finds the right passage and abstains when it should, at least as well as the baseline", async () => {
    const report = await asTableOwner(async (client) => {
      await loadEvalCompanies(client, file, sets, testEmbedder);
      return score(file, await retrieve(client, file, testEmbedder), TEST_SIMILARITY_THRESHOLD);
    });
    const misses = report.results.filter((r) => (r.expected === "abstain" ? !r.abstained : !r.found)).map((r) => r.id);
    expect(misses, `questions that missed: ${misses.join(", ")}`).toEqual([]);
    expect(report.found).toBeGreaterThanOrEqual(baselines.test.found);
    expect(report.abstained).toBeGreaterThanOrEqual(baselines.test.abstained);
  });

  it("has sixteen questions, eight per company, six answerable and two off-topic each, two of them real-model only", () => {
    expect(full.questions).toHaveLength(16);
    expect(full.questions.filter((q) => q.realOnly)).toHaveLength(2);
    for (const company of Object.keys(full.companies)) {
      const mine = full.questions.filter((q) => q.company === company);
      expect(mine).toHaveLength(8);
      expect(mine.filter((q) => q.expect === "abstain")).toHaveLength(2);
    }
  });
});
