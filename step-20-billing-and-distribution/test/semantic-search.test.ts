import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { embedProducts, testEmbedder } from "../scripts/embed-lib.ts";
import { seedCompany } from "../scripts/seed-lib.ts";
import { checkVectors, EMBEDDING_DIMENSIONS, passageEmbeddingText, testEmbed } from "../src/embedding-core";
import { MAX_DOCUMENT_CHARS, splitPolicyDocument } from "../src/search/split";
import { SET_TENANT_SQL } from "../src/tenant";
import { accessToken, addMember, createUser, type TestUser } from "./auth-helpers";
import { asConnector, asTableOwner } from "./db-helpers";
import { callTool, type Send, type ToolReply } from "./helpers";

// Search by meaning, through /mcp, the way Claude and ChatGPT call it. The test
// embedder (EMBEDDER=test, see vitest.config.ts) needs no network; the tools,
// the SQL, pgvector and row-level security are the real ones.

const tokens = new Map<string, string>();
function sendAs(who: TestUser): Send {
  return async (url, init) => {
    let token = tokens.get(who.userId);
    if (!token) tokens.set(who.userId, (token = await accessToken(who)));
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    return exports.default.fetch(url, { ...init, headers });
  };
}
const call = (who: TestUser, name: string, args: Record<string, unknown>) => callTool("modern", name, args, sendAs(who));
const data = <T>(reply: ToolReply) => {
  expect(reply.error).toBeUndefined();
  expect(reply.result?.isError, reply.result?.content?.[0]?.text).not.toBe(true);
  return reply.result?.structuredContent as unknown as T;
};
interface Search {
  abstained: boolean;
  passages: { document: string; title: string; line: number; text: string; similarity: number }[];
}

const DISCOUNTS_15 = "# Discount policy\n\n1. A salesperson may give up to 5% off.\n2. A new customer may receive up to 15% off their first order, the largest discount a salesperson may give alone.\n3. Anything above 15% needs the sales manager.";
const DISCOUNTS_10 = "# Discount policy\n\n1. A salesperson may give up to 3% off.\n2. A new customer may receive up to 10% off their first order, the largest discount a salesperson may give alone.\n3. Anything above 10% needs the owner.";
const QUESTION = "What is the largest discount a salesperson can give a new customer alone?";

describe("embeddings", () => {
  it("the test embedder is deterministic, has 1,024 numbers and points the same way for similar words", () => {
    const a = testEmbed("returns of opened items");
    expect(a).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(testEmbed("returns of opened items")).toEqual(a);
    expect(Math.hypot(...a)).toBeCloseTo(1, 6);
    const dot = (x: number[], y: number[]) => x.reduce((s, n, i) => s + n * y[i], 0);
    expect(dot(a, testEmbed("can opened items be returned"))).toBeGreaterThan(dot(a, testEmbed("warehouse opening hours on friday")));
  });

  it("fails loudly when a model returns the wrong number of numbers", () => {
    expect(() => checkVectors([new Array(768).fill(0.1)], 1)).toThrow(/768 numbers; the database expects 1024/);
    expect(() => checkVectors([], 1)).toThrow(/returned 0 vectors for 1 texts/);
    expect(checkVectors([testEmbed("x y")], 1)).toHaveLength(1);
    expect(passageEmbeddingText("Returns", "Rule")).toBe("Returns: Rule");
  });

  it("the database refuses a vector of the wrong length", async () => {
    await expect(
      asTableOwner(async (client) => {
        await client.query("BEGIN");
        await client.query(SET_TENANT_SQL, ["any-company"]);
        await client.query("INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ('any-company', 'd', 't', 'u')");
        await client.query("INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ('any-company', 'd', 1, 'c', '[1,2,3]')");
      }),
    ).rejects.toThrow(/expected 1024 dimensions, not 3/);
  });
});

describe("splitting a document into passages", () => {
  it("makes one passage per numbered rule, each with the line it starts on", () => {
    const text = "# Returns\n\nSome introduction that is not a rule.\n\n1. First rule\n   continues here.\n2) Second rule.\n\n## Part two\n3. Third rule.";
    expect(splitPolicyDocument(text)).toEqual([
      { line: 5, content: "First rule continues here." },
      { line: 7, content: "Second rule." },
      { line: 10, content: "Third rule." },
    ]);
  });

  it("finds nothing in text with no numbered rules", () => {
    expect(splitPolicyDocument("Just a paragraph.\nAnother line.")).toEqual([]);
  });
});

describe("search_sales_policy and add_policy_document", async () => {
  const alpha = await createUser();
  const beta = await createUser();
  const alphaMember = await createUser();
  await addMember(alpha.orgId, alphaMember.userId, "member");
  // The same person, connected to alpha's company (their token names the company they chose).
  const memberOfAlpha: TestUser = { userId: alphaMember.userId, orgId: alpha.orgId };

  it("an admin loads a document, and the search cites its document and line", async () => {
    const saved = data<{ saved: boolean; replaced: boolean; passages: number }>(
      await call(alpha, "add_policy_document", { document_id: "discounts", title: "Discount policy", text: DISCOUNTS_15 }),
    );
    expect(saved).toEqual({ saved: true, document_id: "discounts", replaced: false, passages: 3 });

    const found = data<Search>(await call(alpha, "search_sales_policy", { question: QUESTION }));
    expect(found.abstained).toBe(false);
    expect(found.passages.length).toBeLessThanOrEqual(3);
    // The rule on line 4 of the document is the top answer, with its citation.
    expect(found.passages[0]).toMatchObject({ document: "discounts", title: "Discount policy", line: 4 });
    expect(found.passages[0].text).toContain("15%");
    expect(found.passages[0].similarity).toBeGreaterThan(0.2);
  });

  it("two companies asking the same question get each their own rule", async () => {
    data(await call(beta, "add_policy_document", { document_id: "discounts", title: "Discount policy", text: DISCOUNTS_10 }));
    const a = data<Search>(await call(alpha, "search_sales_policy", { question: QUESTION }));
    const b = data<Search>(await call(beta, "search_sales_policy", { question: QUESTION }));
    expect(a.passages[0].text).toContain("15%");
    expect(b.passages[0].text).toContain("10%");
    for (const p of a.passages) expect(p.text).not.toContain("10%");
    for (const p of b.passages) expect(p.text).not.toContain("15%");
  });

  it("abstains when nothing is close, and says so", async () => {
    const reply = await call(alpha, "search_sales_policy", { question: "What time does the warehouse open on Fridays?" });
    const result = data<Search & { message: string }>(reply);
    expect(result).toMatchObject({ abstained: true, passages: [] });
    expect(result.message).toMatch(/do not cover it/);
    expect(reply.result?.content?.[0]?.text).toMatch(/do not cover it/);
  });

  it("a company with no documents abstains, and never borrows another company's", async () => {
    const empty = await createUser();
    expect(data<Search>(await call(empty, "search_sales_policy", { question: QUESTION }))).toMatchObject({ abstained: true, passages: [] });
  });

  it("replacing a document replaces it completely, in the same company only", async () => {
    const again = data<{ replaced: boolean; passages: number }>(
      await call(alpha, "add_policy_document", { document_id: "discounts", title: "Discount policy", text: "# Discount policy\n\n1. No discounts at all, ever, for anyone." }),
    );
    expect(again).toMatchObject({ replaced: true, passages: 1 });
    const left = await asTableOwner(async (client) => {
      await client.query("BEGIN");
      await client.query(SET_TENANT_SQL, [alpha.orgId]);
      const n = (await client.query("SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1", [alpha.orgId])).rows[0].n as number;
      await client.query("ROLLBACK");
      return n;
    });
    expect(left).toBe(1);
    const a = data<Search>(await call(alpha, "search_sales_policy", { question: QUESTION }));
    expect(a.passages.every((p) => !p.text.includes("15%"))).toBe(true);
    // The other company still has its own.
    expect(data<Search>(await call(beta, "search_sales_policy", { question: QUESTION })).passages[0].text).toContain("10%");
  });

  it("refuses members, text with no rules, a document that is too large and a made-up company", async () => {
    const forbidden = await call(memberOfAlpha, "add_policy_document", { document_id: "x", title: "X", text: "1. A rule." });
    expect(forbidden.result?.isError).toBe(true);
    expect(forbidden.result?.content?.[0]?.text).toMatch(/Forbidden \(403\)/);

    const none = await call(alpha, "add_policy_document", { document_id: "x", title: "X", text: "No numbered rules here." });
    expect(none.result?.isError).toBe(true);
    expect(none.result?.content?.[0]?.text).toMatch(/No numbered rules/);

    const big = await call(alpha, "add_policy_document", { document_id: "x", title: "X", text: "1. a rule\n".repeat(MAX_DOCUMENT_CHARS / 8) });
    expect(JSON.stringify(big)).toMatch(/too large|characters/);
    expect(big.error !== undefined || big.result?.isError === true).toBe(true);

    const smuggled = await call(alpha, "add_policy_document", { document_id: "x", title: "X", text: "1. A rule.", org_id: beta.orgId });
    expect(smuggled.error !== undefined || smuggled.result?.isError === true).toBe(true);
  });

  it("row-level security hides passages from a connection with no company, or another company", async () => {
    await asConnector(async (client) => {
      expect((await client.query("SELECT count(*)::int AS n FROM policy_passages")).rows[0].n).toBe(0);
      await client.query("BEGIN");
      await client.query(SET_TENANT_SQL, [beta.orgId]);
      const rows = (await client.query("SELECT DISTINCT org_id FROM policy_passages")).rows;
      await client.query("ROLLBACK");
      expect(rows).toEqual([{ org_id: beta.orgId }]);
    });
  });
});

describe("find_products", async () => {
  const owner = await createUser();
  const other = await createUser();
  await asTableOwner(async (client) => {
    await seedCompany(client, owner.orgId);
    await embedProducts(client, owner.orgId, testEmbedder);
  });

  it("finds a product by what it is for, with its price and description", async () => {
    const found = data<{ abstained: boolean; products: { name: string; list_price: number; description: string }[] }>(
      await call(owner, "find_products", { need: "liquid soap to wash plates and pots", limit: 2 }),
    );
    expect(found.abstained).toBe(false);
    expect(found.products[0].name).toBe("Dish Soap 750ml");
    expect(found.products[0].list_price).toBe(2.9);
    expect(found.products[0].description).toMatch(/plates/);
    expect(found.products.length).toBeLessThanOrEqual(2);
  });

  it("abstains when nothing in the catalog is close", async () => {
    expect(data(await call(owner, "find_products", { need: "a spaceship engine for deep space travel" }))).toMatchObject({ abstained: true, products: [] });
  });

  it("a company with no products embedded sees nothing, not another company's", async () => {
    expect(data(await call(other, "find_products", { need: "liquid soap to wash plates and pots" }))).toMatchObject({ abstained: true, products: [] });
  });
});
