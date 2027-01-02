import { skillEntry, type Skill, type SkillReadResult, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import { getPlaybook } from "./playbook";
import { WEEKLY_REORDER_REVIEW, weeklyReorderReviewFiles } from "./weekly-reorder-review";
import { COMPANY_PLAYBOOK, renderPlaybook } from "./render";

type Ctx = Parameters<SkillSource["list"]>[1];
const BASE_URI = "skill://";

async function playbookFiles(ctx: Ctx): Promise<Record<string, string>> {
  return { "SKILL.md": renderPlaybook(await getPlaybook(ctx as never)) };
}

interface Offered { skill: Skill; files: Map<string, string>; }

async function offered(ctx: Ctx): Promise<Offered[]> {
  const built: [string, Record<string, string>][] = [
    [WEEKLY_REORDER_REVIEW, weeklyReorderReviewFiles],
    [COMPANY_PLAYBOOK, await playbookFiles(ctx)],
  ];
  return Promise.all(
    built.map(async ([path, files]) => {
      const skill = await skillEntry(path, files, { baseUri: BASE_URI });
      return { skill, files: new Map(Object.entries(files).map(([name, text]) => [`${BASE_URI}${path}/${name}`, text])) };
    }),
  );
}

export const skillSource: SkillSource = {
  async list(_params, ctx) { return { skills: (await offered(ctx)).map((o) => o.skill) }; },
  async get(uri, ctx) { return (await offered(ctx)).find((o) => o.skill.uri === uri)?.skill; },
  async read(uri, ctx): Promise<SkillReadResult | undefined> {
    for (const o of await offered(ctx)) {
      const text = o.files.get(uri);
      if (text !== undefined) return { text, mimeType: uri.endsWith(".md") ? "text/markdown" : "text/plain" };
    }
    return undefined;
  },
};
