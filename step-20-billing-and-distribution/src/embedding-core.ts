// Embedding facts and helpers with NO imports, so the Worker (src/embeddings.ts),
// the command-line scripts (npm run embed) and the tests all use the same ones.

// The model and its output length. The vector columns in the database are
// vector(1024), so a model that returns anything else must fail loudly here
// instead of failing later inside an INSERT (or, worse, being silently cut).
export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;

// The lowest similarity (1 minus cosine distance) a passage needs to count as
// an answer; below it the search abstains. The two embedders have different
// scales, so each has its own number. The real one is tuned with
// `npm run eval:retrieval` and the value chosen is recorded in NOTES.md.
export const REAL_SIMILARITY_THRESHOLD = 0.56;
export const TEST_SIMILARITY_THRESHOLD = 0.2;

// How many texts go to Workers AI in one call.
export const EMBED_BATCH_SIZE = 25;

// Passages and questions MUST come from the same model: similarity only means
// something between vectors made by the same model (book lesson 19.14).
export function checkVectors(vectors: unknown, expectedCount: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new Error(`The embedding model returned ${Array.isArray(vectors) ? vectors.length : "no"} vectors for ${expectedCount} texts.`);
  }
  for (const vector of vectors) {
    if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS || vector.some((n) => typeof n !== "number" || !Number.isFinite(n))) {
      throw new Error(
        `The embedding model returned a vector of ${Array.isArray(vector) ? vector.length : "an unknown size"} numbers; the database expects ${EMBEDDING_DIMENSIONS}.`,
      );
    }
  }
  return vectors as number[][];
}

// How pgvector reads a vector from text: '[0.1,0.2,...]'. Sent as a bound
// parameter and cast with ::vector, never pasted into the SQL.
export function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

// What gets embedded for a passage: the document's title in front of the rule,
// so "Returns: 3. Opened items..." is closer to a question about returns than
// the bare rule would be. Used when storing AND when re-embedding, so both agree.
export function passageEmbeddingText(title: string, content: string): string {
  return `${title}: ${content}`;
}

export function productEmbeddingText(name: string, category: string, description: string): string {
  return `${name} (${category}): ${description}`;
}

// ---------------------------------------------------------------------------
// The test embedder: deterministic, no network, no model. It hashes each word
// into one of 1,024 slots, so two texts that share content words get vectors
// that point the same way. That is enough for unit tests and for the CI
// question set to catch a broken split, a wrong column or a leaking query. It
// does NOT understand meaning ("PO" and "purchase order" look unrelated to it),
// which is exactly why the measured run uses the real model.

const STOP_WORDS = new Set(
  "a an the and or of to in on for with is are was be can do does i we you it its my our your this that these those as at by from if not no any about what how when which who whom there their them they than then so".split(
    " ",
  ),
);

function stem(word: string): string {
  return word.replace(/(ing|ed|es|s)$/, "");
}

// FNV-1a, a tiny hash that gives the same number for the same word everywhere.
function hash(word: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < word.length; i++) {
    h ^= word.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

export function testEmbed(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const words = text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !STOP_WORDS.has(w));
  for (const word of words) {
    const key = stem(word);
    const h = hash(key);
    vector[h % EMBEDDING_DIMENSIONS] += (h >>> 16) & 1 ? 1 : -1;
  }
  const length = Math.sqrt(vector.reduce((sum, n) => sum + n * n, 0));
  // A text with no content words has no direction; a tiny fixed vector keeps it valid.
  if (length === 0) {
    vector[0] = 1;
    return vector;
  }
  return vector.map((n) => n / length);
}
