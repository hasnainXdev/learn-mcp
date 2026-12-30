import { skillEntry, type Skill, type SkillReadResult, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import { getPlaybook } from "./playbook";
import { MONTHLY_SALES_REVIEW, monthlySalesReviewFiles } from "./monthly-sales-review";
import { PLAYBOOK_SKILL_NAME, renderPlaybookSkill } from "./render";

// Which skills this server offers, and which of them a caller may see.
//
//   monthly-sales-review   the same for everyone (fixed text in the code)
//   company-playbook       built from the CALLER'S company's playbook in Neon
//
// The SDK's SkillsExtension does the protocol work (skills/list, skills/get,
// reading files with resources/read, paging, the capability). What we decide is
// here: who sees what, and what the files contain.
//
// Both skills have the same address for every company (skill://company-playbook/SKILL.md),
// and no company or user id is ever part of one or taken from a request. The company
// comes from the verified token, so asking for another company's playbook is not even
// expressible: the same address always means "my company's".
//
// The file digests in each entry are a hash of the file's content. The extension has
// no version number; the digests ARE the version. Edit a playbook and its digest
// changes, so a client that had approved the old skill sees changed content and asks
// again.

type Ctx = Parameters<SkillSource["list"]>[1];

const BASE_URI = "skill://";

async function playbookFiles(ctx: Ctx): Promise<Record<string, string>> {
  return { "SKILL.md": renderPlaybookSkill(await getPlaybook(ctx)) };
}

interface Offered {
  skill: Skill;
  // file URI -> content
  files: Map<string, string>;
}

async function offered(ctx: Ctx): Promise<Offered[]> {
  const built: [string, Record<string, string>][] = [
    [MONTHLY_SALES_REVIEW, monthlySalesReviewFiles],
    [PLAYBOOK_SKILL_NAME, await playbookFiles(ctx)],
  ];
  return Promise.all(
    built.map(async ([path, files]) => {
      const skill = await skillEntry(path, files, { baseUri: BASE_URI });
      return { skill, files: new Map(Object.entries(files).map(([name, text]) => [`${BASE_URI}${path}/${name}`, text])) };
    }),
  );
}

export const skillSource: SkillSource = {
  async list(_params, ctx) {
    return { skills: (await offered(ctx)).map((o) => o.skill) };
  },
  async get(uri, ctx) {
    return (await offered(ctx)).find((o) => o.skill.uri === uri)?.skill;
  },
  async read(uri, ctx): Promise<SkillReadResult | undefined> {
    for (const o of await offered(ctx)) {
      const text = o.files.get(uri);
      if (text !== undefined) return { text, mimeType: uri.endsWith(".md") ? "text/markdown" : "text/plain" };
    }
    return undefined;
  },
};
