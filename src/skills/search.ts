import { canonicalIdentity } from "../normalize.js";
import type { SkillQmdIndex, SkillQmdSearchHit } from "../qmd/skill-index.js";
import type { RecentTurn } from "../types.js";
import type { SkillNameCandidate } from "./name-index.js";
import type { AvailableSkill } from "./types.js";

export function formatSkillExpansionContext(params: {
  conversation?: readonly RecentTurn[];
  candidateTokens?: readonly string[];
}): string | undefined {
  const hasConversation = Boolean(
    params.conversation && params.conversation.length > 0,
  );
  const hasTokens = Boolean(
    params.candidateTokens && params.candidateTokens.length > 0,
  );

  if (!hasConversation && !hasTokens) {
    return undefined;
  }

  const sections: string[] = [
    params.conversation === undefined
      ? "Expand the query to find relevant skills. Stay faithful to the query and preserve its language and script."
      : "You are expanding a query for conversational assistant skill & intent routing.\n" +
        "- Ground the expansion in the ongoing conversation: resolve pronouns, slang, abbreviations, and elliptical expressions using the conversation context.\n" +
        "- Stay faithful to the user's actual intent and context; do not introduce unrelated topics or invent scenarios not grounded in the query or conversation history.\n" +
        "- Write search queries from the user's perspective (search query or direct question); do not write third-person descriptions of the user (avoid '使用者...', 'User asks...').\n" +
        "- Strictly preserve the user's primary language and script (e.g. Traditional Chinese queries must produce Traditional Chinese expansions; never translate into English unless the user query is English).",
  ];

  if (hasTokens && params.candidateTokens) {
    sections.push(
      `Detected candidate skill terms in user query:\n${params.candidateTokens.join(", ")}`,
    );
  }

  if (hasConversation && params.conversation) {
    const conversationLines = params.conversation
      .map((t) => `- [${t.role}] ${t.text.trim()}`)
      .join("\n");
    sections.push(`Recent conversation:\n${conversationLines}`);
  }

  return sections.join("\n\n");
}

export function formatConversationExpansionContext({
  conversation = [],
  candidateTokens,
}: Parameters<typeof formatSkillExpansionContext>[0]): string | undefined {
  return formatSkillExpansionContext({ conversation, candidateTokens });
}

export function searchSkillIndex(
  index: Pick<SkillQmdIndex, "search">,
  query: Omit<Parameters<SkillQmdIndex["search"]>[0], "expansionContext">,
  context: Parameters<typeof formatSkillExpansionContext>[0],
): ReturnType<SkillQmdIndex["search"]> {
  const expansionContext = formatSkillExpansionContext(context);
  return index.search({
    ...query,
    ...(expansionContext ? { expansionContext } : {}),
  });
}

export type FusedSkillHit = Omit<SkillQmdSearchHit, "name"> & {
  skill: AvailableSkill;
  nameScore?: number;
  sources: ("name-match" | "direct-retrieval")[];
};

export function fuseNameAndQmdRrf({
  visibleSkills,
  nameCandidates,
  qmdHits,
  nameMatchWeight,
  k = 60,
}: {
  visibleSkills: readonly AvailableSkill[];
  nameCandidates: readonly SkillNameCandidate[];
  qmdHits: readonly SkillQmdSearchHit[];
  nameMatchWeight: number;
  k?: number;
}): FusedSkillHit[] {
  // QMD evidence belongs to its published skill name, even when another
  // visible skill has the same NFKC identity.
  const visibleByName = new Map(
    visibleSkills.map((skill) => [skill.name.toLowerCase(), skill]),
  );
  const visibleByIdentity = new Map(
    visibleSkills.map((skill) => [canonicalIdentity(skill.name), skill]),
  );
  const names = new Map<string, { skill: AvailableSkill; score: number }>();
  for (const { skillName, score } of nameCandidates) {
    const identity = canonicalIdentity(skillName);
    const skill =
      visibleByName.get(skillName.toLowerCase()) ??
      visibleByIdentity.get(identity);
    if (!skill || !identity || !Number.isFinite(score)) continue;
    const current = names.get(identity);
    if (!current || score > current.score)
      names.set(identity, { skill, score });
  }

  const fused = new Map<string, FusedSkillHit>();
  for (const { name, ...hit } of qmdHits) {
    const skill = visibleByName.get(name.toLowerCase());
    if (!skill || !Number.isFinite(hit.score)) continue;
    const current = fused.get(skill.name);
    if (!current || hit.score > current.score) {
      fused.set(skill.name, { ...hit, skill, sources: ["direct-retrieval"] });
    }
  }

  [...names.entries()]
    .sort(
      ([leftId, left], [rightId, right]) =>
        right.score - left.score || leftId.localeCompare(rightId, "en"),
    )
    .forEach(([, { skill, score: nameScore }], rank) => {
      const nameRrf = nameMatchWeight / (k + rank + 1);
      const qmd = fused.get(skill.name);
      fused.set(skill.name, {
        ...qmd,
        skill,
        nameScore,
        score: nameRrf + (qmd?.score ?? 0),
        sources: qmd ? ["name-match", "direct-retrieval"] : ["name-match"],
      });
    });

  return [...fused.values()].sort(
    (left, right) =>
      right.score - left.score ||
      canonicalIdentity(left.skill.name).localeCompare(
        canonicalIdentity(right.skill.name),
        "en",
      ),
  );
}
