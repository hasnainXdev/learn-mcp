import { describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-lib.ts";
import { forTenant } from "../src/db";
import { asOwner, callerFor } from "./db-helpers";
import { QUESTION_IDS, QUESTIONS, runQuestion, valuesFor } from "../src/sales/questions";

// The fixed SQL behind the ten questions, checked as SQL.

describe("the question queries", () => {
  it.each(QUESTION_IDS)("%s binds exactly the parameters it uses, in both designs", (id) => {
    const question = QUESTIONS[id];
    for (const design of ["normalized", "flat"] as const) {
      const used = [...new Set([...question[design].matchAll(/\$(\d+)/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
      // $1 is the company, then one placeholder for each filter the question uses.
      expect(used).toEqual(Array.from({ length: question.uses.length + 1 }, (_, i) => i + 1));
    }
    expect(valuesFor(question, "co", { limit: 7, from: "2026-01-01" })).toHaveLength(question.uses.length + 1);
  });

  it.each(QUESTION_IDS)("%s filters every table by the company", (id) => {
    for (const design of ["normalized", "flat"] as const) {
      const sql = QUESTIONS[id][design];
      // Every statement takes the company as $1 and applies it to its driving table.
      expect(sql).toMatch(/org_id = \$1/);
      // Nothing is built from text: no template pieces are left in the SQL.
      expect(sql).not.toContain("${");
    }
  });

  it.each(QUESTION_IDS)("%s returns the columns it promises, in both designs", async (id) => {
    await asOwner((client) => seedCompany(client, "columns-check").catch((e) => { if (!/already has/.test(String(e))) throw e; }));
    for (const design of ["normalized", "flat"] as const) {
      const rows = await forTenant(callerFor("columns-check"), (client) => runQuestion(client, id, design, "columns-check", { limit: 5 }));
      expect(rows.length).toBeGreaterThan(0);
      expect(Object.keys(rows[0])).toEqual(QUESTIONS[id].columns);
    }
  });

  it("returns nothing for a company that does not exist", async () => {
    for (const id of QUESTION_IDS) {
      for (const design of ["normalized", "flat"] as const) {
        const rows = await forTenant(callerFor("nobody-here"), (client) => runQuestion(client, id, design, "nobody-here", { limit: 5 }));
        // average_order_value always returns its one summary row, with nothing in it.
        if (id === "average_order_value") expect(rows[0]).toMatchObject({ orders: 0, revenue: null });
        else expect(rows).toEqual([]);
      }
    }
  });
});
