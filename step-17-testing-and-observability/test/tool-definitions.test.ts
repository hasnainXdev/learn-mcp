import { describe, expect, it } from "vitest";
import { rpc } from "./helpers";

// THE TOOL DEFINITIONS ARE PROMPTS. A reworded description can make a model stop choosing a tool, and
// no ordinary test notices. This test keeps a checked-in copy of exactly what a client is shown
// (evals/tools.json, name, description, input schema, annotations) and FAILS when the live definitions
// differ. The fix is deliberate: run `npm run evals:snapshot`, commit the new file, and run
// `npm run evals` to see whether the model still picks the right tools. The evals read that same file,
// so they always test what the server really offers.

describe("tool definitions", () => {
  it("match evals/tools.json: change them on purpose, then re-run the evals", async () => {
    const reply = await rpc("modern", "tools/list", {});
    const tools = (reply.result as unknown as { tools: { name: string; title?: string; description?: string; inputSchema: unknown; annotations?: unknown; _meta?: unknown }[] }).tools;
    const snapshot = tools
      .map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations }))
      .sort((a, b) => (a.name < b.name ? -1 : 1));
    await expect(`${JSON.stringify(snapshot, null, 2)}\n`).toMatchFileSnapshot("../evals/tools.json");
  });
});
