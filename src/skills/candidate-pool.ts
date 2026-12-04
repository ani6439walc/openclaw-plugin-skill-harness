import { canonicalIdentity } from "../normalize.js";
import type { SkillQmdSearchHit } from "../qmd/skill-index.js";
import type { SkillCollectionKind } from "../session/tracker.js";
import type { FusedSkillHit } from "./search.js";
import type { AvailableSkill } from "./types.js";

function normalizeSkillCollection(
  collection: string,
): SkillCollectionKind | undefined {
  const name = collection.trim().toLowerCase();
  if (name === "skill-meta" || name === "meta") return "meta";
  if (name === "skill-body" || name === "body") return "body";
  if (name === "skill-references" || name === "references") return "references";
  return undefined;
}

export function qmdCollections({
  evidence,
}: Pick<SkillQmdSearchHit, "evidence">): {
  collections?: SkillCollectionKind[];
  topCollection?: SkillCollectionKind;
} {
  const collections = [
    ...new Set(
      (evidence ?? []).flatMap(({ collection }) => {
        const kind = normalizeSkillCollection(collection);
        return kind ? [kind] : [];
      }),
    ),
  ];
  return {
    collections: collections.length > 0 ? collections : undefined,
    topCollection: evidence?.[0]
      ? normalizeSkillCollection(evidence[0].collection)
      : collections[0],
  };
}

export function skillDiscoveryAttribution(hit: FusedSkillHit): {
  name: string;
  source: "name-match" | "direct-retrieval";
  collections?: SkillCollectionKind[];
  topCollection?: SkillCollectionKind;
} {
  // Keep historical statistics comparable when both channels find a skill.
  const fromName =
    hit.nameScore !== undefined &&
    hit.nameScore >= (hit.semanticScore ?? -Infinity);
  return {
    name: hit.skill.name,
    source: fromName ? "name-match" : "direct-retrieval",
    ...(fromName
      ? { collections: ["meta"], topCollection: "meta" }
      : qmdCollections(hit)),
  };
}

/** Graph expansion supplies candidates, never scores or automatic selections. */
export function buildSkillCandidateSuperset(params: {
  originals: readonly FusedSkillHit[];
  expanded: readonly AvailableSkill[];
  expandedNames: readonly string[];
  visibleSkills: readonly AvailableSkill[];
}): {
  candidateSkills: AvailableSkill[];
  candidateSources: Record<string, string[]>;
} {
  const candidateSkills: AvailableSkill[] = [];
  const candidateSources: Record<string, string[]> = Object.create(null);
  for (const { skill, sources } of params.originals) {
    candidateSkills.push(skill);
    candidateSources[skill.name] = [...sources];
  }
  const visible = new Map(
    params.visibleSkills.map((skill) => [canonicalIdentity(skill.name), skill]),
  );
  for (const candidate of params.expanded) {
    if (!params.expandedNames.includes(candidate.name)) continue;
    const skill = visible.get(canonicalIdentity(candidate.name));
    if (!skill || candidateSources[skill.name]) continue;
    candidateSkills.push(skill);
    candidateSources[skill.name] = ["related-declared"];
  }
  return { candidateSkills, candidateSources };
}
