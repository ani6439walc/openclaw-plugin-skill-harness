import type { RelationDecision } from "../skills/related.js";
import {
  DEFAULT_RELATION_RELEVANCE_THRESHOLD,
  ROUTING_ADVISORY_SKILLS_ONLY_HEADER,
  SKILL_HARNESS_PLUGIN_TAG,
} from "../constants.js";
import type { AvailableSkill } from "../types.js";

export function normalizeKeywords(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const keyword = item.trim().toLowerCase().replace(/\s+/g, " ");
    if (!keyword || seen.has(keyword)) continue;
    seen.add(keyword);
    keywords.push(keyword);
    if (keywords.length === 8) break;
  }
  return keywords;
}

function formatField(value: string | null | undefined): string {
  return (value ?? "")
    .replace(/[\s\u0085]+/gu, " ")
    .trim()
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function formatSkillList(
  skills: readonly AvailableSkill[],
  relations: readonly RelationDecision[] = [],
  relationRelevanceThreshold = DEFAULT_RELATION_RELEVANCE_THRESHOLD,
): string {
  const lines: string[] = [];
  for (const skill of skills) {
    const name = formatField(skill.name);
    const description = formatField(skill.description);
    lines.push(description ? `- ${name}: ${description}` : `- ${name}`);
    for (const relation of relations) {
      if (
        !relation.injected ||
        relation.score < relationRelevanceThreshold ||
        relation.skill !== skill.name
      )
        continue;
      const kind = formatField(relation.relation_type);
      const from = formatField(relation.from);
      const to = formatField(relation.to);
      const reason = formatField(relation.reason);
      const label = `  - relation (${kind}, ${from} -> ${to})`;
      lines.push(reason ? `${label}: ${reason}` : label);
    }
  }
  return lines.join("\n");
}

export function formatMatchedSkills(skills: readonly AvailableSkill[]): string {
  return formatSkillList(skills);
}

export { formatMatchedSkills as formatInputMatchedSkills };

export function buildRoutingContext(params: {
  matchedSkills?: readonly AvailableSkill[];
  inputMatchedSkills?: readonly AvailableSkill[];
  relationDecisions?: readonly RelationDecision[];
  relationRelevanceThreshold?: number;
}): string {
  const matchedSkills: readonly AvailableSkill[] =
    params.matchedSkills ?? params.inputMatchedSkills ?? [];
  if (!matchedSkills.length) return "";
  const skills = formatSkillList(
    matchedSkills,
    params.relationDecisions,
    params.relationRelevanceThreshold,
  );
  return `<${SKILL_HARNESS_PLUGIN_TAG}>\n${ROUTING_ADVISORY_SKILLS_ONLY_HEADER}\n\n${skills}\n</${SKILL_HARNESS_PLUGIN_TAG}>`;
}

export function formatWorkingSetSkills(
  skills: AvailableSkill[] | undefined,
): string {
  if (!skills?.length) return "";
  return `### Working set skills\n\nWhen relevant, load with skill_view before proceeding:\n${formatSkillList(skills)}`;
}
