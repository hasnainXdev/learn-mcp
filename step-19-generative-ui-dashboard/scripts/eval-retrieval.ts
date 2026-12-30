import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { REAL_SIMILARITY_THRESHOLD, TEST_SIMILARITY_THRESHOLD } from "../src/embedding-core.ts";
import { embedderFromEnv, type PolicyFile } from "./embed-lib.ts";
import { migrate } from "./migrate-lib.ts";
import { readMigrations } from "./read-migrations.ts";
import { loadEvalCompanies, retrieve, score, type EvalFile, type PolicySets } from "./retrieval-eval-lib.ts";

// Measures retrieval: runs the twelve questions in evals/retrieval.json against
// a throwaway Postgres on this computer (Docker, never Neon) and prints
//   found in the top three: x of 10     abstained when it should: y of 2
// and exits with an error when either is below evals/retrieval-baseline.json.
//
//   npm run eval:retrieval        the REAL model (bge-m3 on Workers AI); needs
//                                 .env.workers-ai, costs a fraction of a cent
//   npm run eval:retrieval:ci     the deterministic test embedder; free, offline
//
// Pass --threshold 0.45 to score at another threshold. The table at the end shows
// how the numbers move with the threshold: choose the one that finds the most
// answers while still abstaining on the off-topic questions, and write it in NOTES.md.

const root = join(import.meta.dirname, "..");
const fullEvalFile = JSON.parse(readFileSync(join(root, "evals", "retrieval.json"), "utf8")) as EvalFile;
// The word-hashing test embedder cannot answer the questions marked realOnly, so CI skips them.
const evalFile: EvalFile = process.env.EMBEDDER === "test" ? { ...fullEvalFile, questions: fullEvalFile.questions.filter((q) => !q.realOnly) } : fullEvalFile;
const baselines = JSON.parse(readFileSync(join(root, "evals", "retrieval-baseline.json"), "utf8")) as Record<string, { found: number; abstained: number } | null>;

const sets: PolicySets = {};
for (const name of new Set(Object.values(evalFile.companies))) {
  const dir = join(root, "policies", name);
  sets[name] = readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f): PolicyFile => ({ name: f, text: readFileSync(join(dir, f), "utf8") }));
}

const embedder = embedderFromEnv(process.env);
const flag = process.argv.indexOf("--threshold");
const threshold = flag >= 0 ? Number(process.argv[flag + 1]) : embedder.name === "test" ? TEST_SIMILARITY_THRESHOLD : REAL_SIMILARITY_THRESHOLD;
if (!Number.isFinite(threshold)) throw new Error("--threshold needs a number such as 0.45.");

// A throwaway Postgres with pgvector, as in test/global-setup.ts.
const password = randomBytes(12).toString("hex");
const container = execFileSync("docker", ["run", "-d", "--rm", "-e", `POSTGRES_PASSWORD=${password}`, "-p", "127.0.0.1::5432", process.env.TEST_POSTGRES_IMAGE ?? "pgvector/pgvector:pg16"], { encoding: "utf8" }).trim();
let exitCode = 0;
try {
  const port = /:(\d+)\s*$/m.exec(execFileSync("docker", ["port", container, "5432/tcp"], { encoding: "utf8" }))?.[1];
  const connectionString = `postgres://postgres:${password}@127.0.0.1:${port}/postgres`;
  // The image restarts once while it sets itself up, so keep trying for a while.
  let client = new pg.Client({ connectionString });
  for (let attempt = 0; ; attempt++) {
    client = new pg.Client({ connectionString });
    client.on("error", () => undefined);
    try {
      await client.connect();
      await client.query("SELECT 1");
      break;
    } catch (error) {
      await client.end().catch(() => undefined);
      if (attempt >= 60) throw error;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  await migrate(client, readMigrations());
  await loadEvalCompanies(client, evalFile, sets, embedder.embed);
  // From here on, act as the connector: the login the Worker has.
  await client.query("SET ROLE stockroom_app");
  const retrieved = await retrieve(client, evalFile, embedder.embed);
  const report = score(evalFile, retrieved, threshold);

  console.log(`\nEmbedder: ${embedder.name}   threshold: ${threshold}\n`);
  for (const r of report.results) {
    const verdict = r.expected === "abstain" ? (r.abstained ? "abstained  ok " : "ANSWERED  WRONG") : r.found ? "found      ok " : "MISSED     WRONG";
    console.log(`${verdict}  ${r.id.padEnd(6)} best ${r.best.toFixed(3)}  expected ${r.expected.padEnd(18)} got ${r.top.map((t) => `${t.where} (${t.similarity.toFixed(2)})`).join(", ")}`);
  }
  console.log(`\nFound in the top three: ${report.found} of ${report.answerable}`);
  console.log(`Abstained when it should: ${report.abstained} of ${report.offTopic}`);

  console.log("\nHow the numbers move with the threshold:");
  console.log("threshold  found  abstained");
  for (let t = 0.1; t <= 0.9001; t += 0.05) {
    const r = score(evalFile, retrieved, t);
    console.log(`${t.toFixed(2).padStart(9)}  ${String(r.found).padStart(2)}/${r.answerable}   ${r.abstained}/${r.offTopic}`);
  }

  const baseline = baselines[embedder.name];
  if (!baseline) {
    console.log(`\nNo baseline for the ${embedder.name} embedder yet. Put these numbers in evals/retrieval-baseline.json and NOTES.md.`);
  } else if (report.found < baseline.found || report.abstained < baseline.abstained) {
    console.error(`\nFAILED: below the baseline (found ${baseline.found}, abstained ${baseline.abstained}). A change made retrieval worse.`);
    exitCode = 1;
  } else {
    console.log(`\nOK: at or above the baseline (found ${baseline.found}, abstained ${baseline.abstained}).`);
  }
  await client.end();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  exitCode = 1;
} finally {
  execFileSync("docker", ["rm", "-f", container], { stdio: "ignore" });
}
process.exit(exitCode);
