import { SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { skillSource } from "./source";

// One extension for the whole Worker (it holds no request data: the source reads the
// caller from each request's context). Every server createServer builds attaches it.
//
// cacheHint: what a client may cache from skills/list, skills/get and file reads.
// "private" because the answers depend on WHO asks (the company-playbook is
// per company): a shared cache must never hand one company's skill to another.
// ttlMs 0 means a client asks again each time, so an edited playbook shows at once.
export const skills = new SkillsExtension({
  source: skillSource,
  cacheHint: { ttlMs: 0, cacheScope: "private" },
});
