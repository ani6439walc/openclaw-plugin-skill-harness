import { describe, expect, it } from "vitest";
import {
  SKILL_HARNESS_ROUTING_CONTEXT,
  SKILL_HARNESS_SYSTEM_CONTEXT,
} from "./system-context.js";

describe("SKILL_HARNESS_SYSTEM_CONTEXT", () => {
  it("defines fixed skill discovery guidance without per-turn routing policy", () => {
    expect(SKILL_HARNESS_SYSTEM_CONTEXT).toContain("## Skills\n");
    expect(SKILL_HARNESS_SYSTEM_CONTEXT).toContain("straightforward tasks");
    expect(SKILL_HARNESS_SYSTEM_CONTEXT).toContain("before following");
    expect(SKILL_HARNESS_SYSTEM_CONTEXT).not.toContain("partially relevant");
    expect(
      Buffer.byteLength(
        SKILL_HARNESS_SYSTEM_CONTEXT + "\n\n" + SKILL_HARNESS_ROUTING_CONTEXT,
      ),
    ).toBeLessThanOrEqual(1200);
    expect(SKILL_HARNESS_SYSTEM_CONTEXT).toContain("`skill_list`");
    expect(SKILL_HARNESS_SYSTEM_CONTEXT).toContain("`skill_search`");
    expect(SKILL_HARNESS_SYSTEM_CONTEXT).toContain("`skill_view`");
    expect(SKILL_HARNESS_SYSTEM_CONTEXT).not.toContain("`skill_manage`");
    expect(SKILL_HARNESS_SYSTEM_CONTEXT).not.toContain("`skill_experience`");
    expect(SKILL_HARNESS_SYSTEM_CONTEXT).toContain(
      "Use only the Skill Harness tools exposed in the current turn",
    );
    expect(SKILL_HARNESS_SYSTEM_CONTEXT).toContain(
      "When a workflow supplies a narrower tool allowlist",
    );
    expect(SKILL_HARNESS_SYSTEM_CONTEXT).not.toContain(
      "### Using Skill Harness context",
    );
    expect(SKILL_HARNESS_SYSTEM_CONTEXT).not.toContain(
      "domain_skill_candidates",
    );
    expect(SKILL_HARNESS_SYSTEM_CONTEXT).not.toContain("Instruction Hint");
    expect(SKILL_HARNESS_SYSTEM_CONTEXT).not.toContain(
      "search with 1-3 concise task concepts",
    );
  });

  it("contains no runtime skill inventory or per-turn payload", () => {
    expect(SKILL_HARNESS_SYSTEM_CONTEXT).not.toContain("<available_skills>");
    expect(SKILL_HARNESS_SYSTEM_CONTEXT).not.toContain(
      "<domain_skill_candidates>",
    );
    expect(SKILL_HARNESS_SYSTEM_CONTEXT).not.toContain("<skill_harness_plugin");
    expect(SKILL_HARNESS_SYSTEM_CONTEXT).not.toMatch(/\/[^\s`]+\/SKILL\.md/);
  });

  it("defines routing context guidance without obsolete intent concepts", () => {
    expect(
      SKILL_HARNESS_ROUTING_CONTEXT.startsWith(
        "### Using Skill Harness context",
      ),
    ).toBe(true);
    expect(SKILL_HARNESS_ROUTING_CONTEXT).not.toContain('<intent name="...">');
    expect(SKILL_HARNESS_ROUTING_CONTEXT).not.toContain("intent guidance");
    expect(SKILL_HARNESS_ROUTING_CONTEXT).toContain("list relevant skills");
    expect(SKILL_HARNESS_ROUTING_CONTEXT).not.toContain(
      "intent_matched_skills",
    );
    expect(SKILL_HARNESS_ROUTING_CONTEXT).not.toContain("skill_candidates");
    expect(SKILL_HARNESS_ROUTING_CONTEXT).not.toContain("matched_experiences");
    expect(SKILL_HARNESS_ROUTING_CONTEXT).not.toContain(
      "domain_skill_candidates",
    );
    expect(SKILL_HARNESS_ROUTING_CONTEXT).not.toContain("Instruction Hint");
    expect(SKILL_HARNESS_ROUTING_CONTEXT).not.toContain(
      "## Skills (mandatory)",
    );
    expect(SKILL_HARNESS_ROUTING_CONTEXT).not.toContain("skill_manage");
  });
});
