import { SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { skillSource } from "./source";

export const skillsExtension = new SkillsExtension({
  source: skillSource,
  cacheHint: { ttlMs: 0, cacheScope: "private" },
});

export function registerSkills(server: import("@modelcontextprotocol/server").McpServer): void {
  skillsExtension.attach(server);
}
