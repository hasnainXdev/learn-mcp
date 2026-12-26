import { describe, expect, it } from "vitest";
import { findUnscopedQueries } from "../scripts/query-lint.ts";

// The search for business queries with no company filter (scripts/query-lint.ts),
// tested on its own, so a green result on the real source means something.

const lint = (sql: string) => findUnscopedQueries("x.ts", `const q = \`${sql}\`;`);

describe("findUnscopedQueries", () => {
  it.each([
    ["no filter at all", "SELECT * FROM orders"],
    ["a filter on something else", "SELECT * FROM orders WHERE order_date > $1"],
    ["org_id only in a join, not as the caller's filter", "SELECT * FROM orders o JOIN customers c ON c.org_id = o.org_id WHERE o.order_date > $1"],
    ["a filter on a different parameter", "SELECT * FROM orders WHERE org_id = $2"],
    ["a delete", "DELETE FROM order_items WHERE order_id = $1"],
    ["an update", "UPDATE products SET list_price = 1 WHERE product_id = $1"],
    ["the spreadsheet table", "SELECT customer_name FROM staging.flat_sales"],
    ["an insert-select that reads without a filter", "INSERT INTO order_items (org_id, order_id) SELECT $1, order_id FROM orders"],
    ["an insert that does not write the company first", "INSERT INTO orders (order_id, org_id) VALUES ($1, $2)"],
  ])("flags %s", (_label, sql) => {
    expect(lint(sql)).toHaveLength(1);
  });

  it.each([
    ["a filter", "SELECT * FROM orders WHERE org_id = $1"],
    ["a qualified filter", "SELECT * FROM orders o WHERE o.org_id = $1 AND o.order_date > $2"],
    ["a typed parameter", "SELECT * FROM orders o WHERE o.org_id = $1::text"],
    ["a filter on every side of a join", "SELECT 1 FROM orders o JOIN customers c ON c.org_id = o.org_id WHERE c.org_id = $1"],
    ["a plain insert that writes the company first", "INSERT INTO orders (org_id, order_id) VALUES ($1, $2)"],
    ["an insert-select with a filter", "INSERT INTO order_items (org_id, order_id) SELECT $1, order_id FROM orders WHERE org_id = $1"],
    ["a query that touches no business table", "SELECT 1 FROM pg_class WHERE relname = $1"],
    ["text that is not SQL", "Created order FROM the orders table"],
  ])("lets through %s", (_label, sql) => {
    expect(lint(sql)).toEqual([]);
  });

  it("ignores a table named in a comment", () => {
    expect(findUnscopedQueries("x.ts", "// SELECT * FROM orders\n/* SELECT * FROM customers */\nconst a = 1;")).toEqual([]);
  });

  it("reads double-quoted and single-quoted strings too, and reports where", () => {
    const found = findUnscopedQueries("src/x.ts", `const a = "SELECT * FROM customers"; const b = 'DELETE FROM products';`);
    expect(found.map((f) => f.sql)).toEqual(["SELECT * FROM customers", "DELETE FROM products"]);
    expect(found[0].file).toBe("src/x.ts");
  });
});
