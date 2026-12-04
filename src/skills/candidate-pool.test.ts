import { describe, expect, it } from "vitest";
import {
  buildSkillCandidateSuperset,
  skillDiscoveryAttribution,
} from "./candidate-pool.js";
import type { FusedSkillHit } from "./search.js";

const alpha = { name: "alpha", description: "Alpha", location: "" };
const beta = { name: "beta", description: "Beta", location: "" };
const gamma = { name: "gamma", description: "Gamma", location: "/gamma" };

describe("buildSkillCandidateSuperset", () => {
  it("preserves ranked originals and adds visible related skills without fabricating scores", () => {
    const losingGamma = { ...gamma, name: "GAMMA", location: "/losing" };
    const hidden = { name: "hidden", description: "Hidden", location: "" };
    const originals: FusedSkillHit[] = [
      { skill: beta, score: 0.09, sources: ["direct-retrieval"] },
      {
        skill: alpha,
        score: 0.08,
        sources: ["name-match", "direct-retrieval"],
      },
    ];

    const result = buildSkillCandidateSuperset({
      originals,
      expanded: [alpha, losingGamma, hidden],
      expandedNames: ["GAMMA", "hidden"],
      visibleSkills: [alpha, beta, gamma],
    });
    expect(result.candidateSources).toEqual({
      beta: ["direct-retrieval"],
      alpha: ["name-match", "direct-retrieval"],
      gamma: ["related-declared"],
    });
    expect(result.candidateSkills).toEqual([beta, alpha, gamma]);
    expect(result.candidateSkills.every((skill) => !("score" in skill))).toBe(
      true,
    );
  });
});

describe("skillDiscoveryAttribution", () => {
  it("keeps pre-fusion source and collection attribution while retaining both sources for selection", () => {
    const hit: FusedSkillHit = {
      skill: alpha,
      score: 0.13,
      nameScore: 0.6,
      semanticScore: 0.7,
      evidence: [
        { collection: "skill-body", path: "alpha/SKILL.md", score: 0.04 },
        { collection: "skill-meta", path: "alpha/SKILL.md", score: 0.03 },
      ],
      sources: ["name-match", "direct-retrieval"],
    };
    expect(skillDiscoveryAttribution(hit)).toEqual({
      name: "alpha",
      source: "direct-retrieval",
      collections: ["body", "meta"],
      topCollection: "body",
    });
    expect(skillDiscoveryAttribution({ ...hit, nameScore: 0.7 })).toEqual({
      name: "alpha",
      source: "name-match",
      collections: ["meta"],
      topCollection: "meta",
    });
  });
});
