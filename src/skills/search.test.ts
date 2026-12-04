import { describe, expect, it } from "vitest";
import { formatSkillExpansionContext, fuseNameAndQmdRrf } from "./search.js";

const visibleSkills = ["alpha", "beta", "gamma", "delta", "epsilon"].map(
  (name) => ({ name, description: name, location: "" }),
);

describe("fuseNameAndQmdRrf", () => {
  it("ranks visible canonical name matches once and adds their RRF to QMD", () => {
    const evidence = [
      { collection: "skill-body", path: "beta/SKILL.md", score: 0.04 },
    ];
    const results = fuseNameAndQmdRrf({
      visibleSkills,
      nameCandidates: [
        { skillName: "gamma", score: 0.8, source: "name-match" },
        { skillName: "BETA", score: 0.8, source: "name-match" },
        { skillName: "beta", score: 0.2, source: "name-match" },
        { skillName: "ALPHA", score: 0.9, source: "name-match" },
        { skillName: "hidden", score: 1, source: "name-match" },
      ],
      qmdHits: [
        { name: "beta", score: 0.04, semanticScore: 0.1, evidence },
        { name: "epsilon", score: 0.02 },
        { name: "delta", score: 0.02 },
        { name: "hidden", score: 0.99 },
      ],
      nameMatchWeight: 4,
    });
    expect(results.map(({ skill }) => skill.name)).toEqual([
      "beta",
      "alpha",
      "gamma",
      "delta",
      "epsilon",
    ]);
    expect(results[0]).toMatchObject({
      score: 0.04 + 4 / 62,
      semanticScore: 0.1,
      evidence,
      sources: ["name-match", "direct-retrieval"],
    });
    expect(results[1]).toMatchObject({
      score: 4 / 61,
      sources: ["name-match"],
    });
    expect(results[1]).not.toHaveProperty("evidence");
    expect(results[2].score).toBe(4 / 63);
    expect(results[3]).toMatchObject({
      score: 0.02,
      sources: ["direct-retrieval"],
    });
  });
});

describe("formatSkillExpansionContext", () => {
  it("uses query-focused instructions for a standalone skill search", () => {
    expect(
      formatSkillExpansionContext({ candidateTokens: [] }),
    ).toBeUndefined();
    const context = formatSkillExpansionContext({
      candidateTokens: ["kubernetes"],
    });
    expect(context).toContain(
      "Detected candidate skill terms in user query:\nkubernetes",
    );
    expect(context).not.toContain("conversation");
  });
});
