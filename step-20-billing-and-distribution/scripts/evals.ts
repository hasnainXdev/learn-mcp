import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

// EVALS: does a real model pick the right tool for a realistic request?
//
//   npm run evals
//
// Part 1 (always): the CHOICE eval. Each prompt in evals/prompts.json is sent to the Claude API
// together with the server's tool definitions (evals/tools.json: exactly what tools/list returns,
// kept in step by test/tool-definitions.test.ts). The model is asked to pick a tool; NOTHING IS RUN.
// We check that the tool it picked is one the prompt allows, and that any expected arguments appear.
//
// Part 2 (when EVAL_MCP_TOKEN is set): a short RUN of the read-only prompts through the Claude API's
// MCP connector, with the deployed server attached. The connector really calls the tools, so only
// read-only tools are enabled and no widgets come back (widgets are checked in the manual pass).
//
// The Anthropic API key and the optional token live in .env.evals (git-ignored), never in .dev.vars:
// the Worker is handed everything in .dev.vars, and it must never hold these. Each run costs a few cents.
//
//   ANTHROPIC_API_KEY=<your key>           required
//   EVAL_MODEL=claude-sonnet-5-5          optional
//   EVAL_MCP_URL=https://.../mcp          for part 2 (default: the step 17 server)
//   EVAL_MCP_TOKEN=<an access token>      for part 2; how to get one: evals/README.md

const root = path.join(import.meta.dirname, "..");
const KEY = process.env.ANTHROPIC_API_KEY;
const MODEL = process.env.EVAL_MODEL ?? "claude-sonnet-5-5";
const MCP_URL = process.env.EVAL_MCP_URL ?? "https://learn-mcp-step-20.tryfrelancer23.workers.dev/mcp";
const MCP_TOKEN = process.env.EVAL_MCP_TOKEN;
// The release gate: the choice eval must pass at least this share of the prompts, or the script exits 1
// and CI blocks the release. A change of description that makes the model stop choosing a tool lowers it.
const MIN_PASS_RATE = Number(process.env.EVAL_MIN_PASS_RATE ?? "0.85");

if (!KEY) {
  console.error("No ANTHROPIC_API_KEY. Put it in .env.evals (git-ignored) and run: npm run evals");
  process.exit(1);
}

interface Prompt {
  id: number;
  scenario: string;
  prompt: string;
  expectedTools: string[];
  expectedArguments: Record<string, unknown>;
  // For show_dashboard: panel sources the model's choice must include (it may add more).
  expectedPanels?: string[];
  widget: string | null;
  readOnly: boolean;
}
interface ToolDef {
  name: string;
  description?: string;
  inputSchema: unknown;
  annotations?: { readOnlyHint?: boolean };
}

const prompts = JSON.parse(readFileSync(path.join(root, "evals/prompts.json"), "utf8")) as Prompt[];
const tools = JSON.parse(readFileSync(path.join(root, "evals/tools.json"), "utf8")) as ToolDef[];

async function messages(body: Record<string, unknown>, beta?: string): Promise<{ content: { type: string; name?: string; input?: Record<string, unknown>; is_error?: boolean }[]; stop_reason: string }> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": KEY as string, "anthropic-version": "2023-06-01", "content-type": "application/json", ...(beta ? { "anthropic-beta": beta } : {}) },
      body: JSON.stringify(body),
    });
    if (response.ok) return (await response.json()) as never;
    if (attempt < 4 && [429, 500, 529].includes(response.status)) {
      await new Promise((r) => setTimeout(r, 2000 * attempt));
      continue;
    }
    // The API's own message, never our key.
    throw new Error(`Claude API ${response.status}: ${(await response.text()).slice(0, 300)}`);
  }
}

const SYSTEM =
  "You are the sales assistant for a small distributor, working through the Stockroom tools. The person asking is signed in to their own company and is allowed to use every tool. When a request needs a tool, call the single best first tool.";

const isSubset = (expected: Record<string, unknown>, actual: Record<string, unknown>) =>
  Object.entries(expected).every(([k, v]) => JSON.stringify(actual[k])?.toLowerCase() === JSON.stringify(v).toLowerCase());

interface Row {
  id: number;
  scenario: string;
  chose: string;
  ok: boolean;
  note: string;
}

async function choiceEval(): Promise<Row[]> {
  const rows: Row[] = [];
  for (const p of prompts) {
    const reply = await messages({
      model: MODEL,
      max_tokens: 1024,
      system: SYSTEM,
      tools: tools.map((t) => ({ name: t.name, description: t.description ?? "", input_schema: t.inputSchema })),
      tool_choice: { type: "auto" },
      messages: [{ role: "user", content: p.prompt }],
    });
    const use = reply.content.find((c) => c.type === "tool_use");
    if (!use?.name) {
      rows.push({ id: p.id, scenario: p.scenario, chose: "(no tool)", ok: false, note: "answered in words instead of calling a tool" });
      continue;
    }
    const rightTool = p.expectedTools.includes(use.name);
    const rightArgs = !rightTool || use.name !== p.expectedTools[0] || isSubset(p.expectedArguments, use.input ?? {});
    // A dashboard is judged by the panels it is made of, not only by the tool name.
    const chosenPanels = use.name === "show_dashboard" && Array.isArray(use.input?.panels) ? (use.input.panels as { source?: string }[]).map((x) => x.source ?? "") : [];
    const missing = use.name === "show_dashboard" ? (p.expectedPanels ?? []).filter((source) => !chosenPanels.includes(source)) : [];
    const ok = rightTool && rightArgs && missing.length === 0;
    rows.push({ id: p.id, scenario: p.scenario, chose: use.name === "show_dashboard" ? `show_dashboard [${chosenPanels.join(", ")}]` : use.name, ok, note: !rightTool ? `expected ${p.expectedTools.join(" or ")}` : !rightArgs ? `arguments differ from ${JSON.stringify(p.expectedArguments)}` : missing.length > 0 ? `missing panels: ${missing.join(", ")}` : "" });
    process.stdout.write(ok ? "." : "x");
  }
  process.stdout.write("\n");
  return rows;
}

async function connectorRun(): Promise<Row[]> {
  const readOnly = new Set(tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name));
  const rows: Row[] = [];
  for (const p of prompts.filter((q) => q.readOnly && q.expectedTools.every((t) => readOnly.has(t)))) {
    // Everything switched off, then only the read-only tools on: the connector cannot write.
    const configs = Object.fromEntries([...readOnly].map((name) => [name, { enabled: true }]));
    try {
      const reply = await messages(
        {
          model: MODEL,
          max_tokens: 1500,
          system: SYSTEM,
          messages: [{ role: "user", content: p.prompt }],
          mcp_servers: [{ type: "url", url: MCP_URL, name: "stockroom", authorization_token: MCP_TOKEN }],
          tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom", default_config: { enabled: false }, configs }],
        },
        "mcp-client-2025-11-20",
      );
      const used = reply.content.filter((c) => c.type === "mcp_tool_use").map((c) => c.name as string);
      const results = reply.content.filter((c) => c.type === "mcp_tool_result");
      const failed = results.some((r) => r.is_error === true);
      const ok = used.some((u) => p.expectedTools.includes(u)) && !failed;
      rows.push({ id: p.id, scenario: p.scenario, chose: used.join(", ") || "(no tool)", ok, note: failed ? "a tool returned an error" : ok ? "" : `expected ${p.expectedTools.join(" or ")}` });
      process.stdout.write(ok ? "." : "x");
    } catch (error) {
      rows.push({ id: p.id, scenario: p.scenario, chose: "(error)", ok: false, note: (error as Error).message.slice(0, 120) });
      process.stdout.write("x");
    }
  }
  process.stdout.write("\n");
  return rows;
}

const table = (rows: Row[]) =>
  ["| # | Scenario | Chose | Result | Note |", "| --- | --- | --- | --- | --- |", ...rows.map((r) => `| ${r.id} | ${r.scenario} | ${r.chose} | ${r.ok ? "pass" : "FAIL"} | ${r.note} |`)].join("\n");

console.log(`Choice eval: ${prompts.length} prompts against ${tools.length} tools with ${MODEL}`);
const choice = await choiceEval();
let run: Row[] | undefined;
if (MCP_TOKEN) {
  console.log(`Connector run against ${MCP_URL}`);
  run = await connectorRun();
} else {
  console.log("Connector run skipped: no EVAL_MCP_TOKEN (see evals/README.md).");
}

const passed = (rows: Row[]) => `${rows.filter((r) => r.ok).length} of ${rows.length}`;
const report = [
  "# Eval results (automatic)",
  "",
  `Model: \`${MODEL}\`. Run: ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC. Tool definitions: \`evals/tools.json\` (${tools.length} tools).`,
  "",
  `## Choice eval: ${passed(choice)} chose an allowed tool`,
  "",
  table(choice),
  "",
  run ? `## Connector run (read-only tools): ${passed(run)} called an allowed tool without an error\n\n${table(run)}\n` : "## Connector run\n\nNot run (no EVAL_MCP_TOKEN).\n",
].join("\n");
writeFileSync(path.join(root, "evals/RESULTS.md"), report);
console.log(`Choice eval: ${passed(choice)}${run ? `. Connector run: ${passed(run)}` : ""}. Written to evals/RESULTS.md`);
const rate = choice.filter((r) => r.ok).length / choice.length;
console.log(`Pass rate ${(rate * 100).toFixed(0)}% (the release gate needs ${(MIN_PASS_RATE * 100).toFixed(0)}%).`);
if (rate < MIN_PASS_RATE) {
  console.error("EVAL GATE FAILED: the model chooses the right tool less often than the gate allows. See evals/RESULTS.md.");
  process.exitCode = 1;
}
