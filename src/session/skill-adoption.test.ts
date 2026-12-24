import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { extractSkillInfo, SessionTracker } from "./tracker.js";
import { StatsAggregator } from "../stats/aggregator.js";

const roots: string[] = [];
afterEach(() =>
  roots
    .splice(0)
    .forEach((root) => fs.rmSync(root, { recursive: true, force: true })),
);
const markdown =
  "---\nname: sample\ndescription: Sample skill.\n---\nInstructions.";

describe("skill adoption evidence", () => {
  it.each([
    {
      command: "cat /skills/sample/SKILL.md",
      result: "missing",
      success: false,
      error: "exit 1",
      adopted: false,
    },
    {
      command: "cat /skills/sample/SKILL.md",
      result: markdown,
      success: false,
      adopted: false,
    },
    {
      command: "cat /skills/sample/SKILL.md",
      result: markdown,
      error: "failed",
      adopted: false,
    },
    {
      command: "ls /skills/sample/SKILL.md",
      result: "/skills/sample/SKILL.md",
      success: true,
      adopted: false,
    },
    {
      command: "cat /skills/sample/SKILL.md",
      result: "",
      success: true,
      adopted: false,
    },
    {
      command: "cat /skills/sample/SKILL.md",
      result: "---\nname: sample",
      success: true,
      adopted: false,
    },
    {
      command: "cat /skills/sample/SKILL.md",
      result: markdown,
      success: true,
      adopted: true,
    },
  ])(
    "counts only verified reads: $command / $result / $success",
    async ({ command, result, success, error, adopted }) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "skill-adoption-"));
      roots.push(root);
      const tracker = SessionTracker.create(root);
      await tracker.preparePromptTurn({
        sessionId: "session",
        agentId: "main",
        runId: "turn",
        input: "read skill",
        startedAt: new Date().toISOString(),
      });
      const call = {
        toolCallId: "call",
        name: "exec",
        params: { command },
        result,
        success,
        error,
      };
      for (let i = 0; i < 2; i++)
        await tracker.mergeTurnAndPersist({
          sessionId: "session",
          expectedTurnKey: "turn",
          data: {
            matchedSkills: ["sample"],
            toolCalls: [call],
          },
        });
      await tracker.finalizeTurnFromAgentEnd({
        sessionId: "session",
        expectedTurnKey: "turn",
        endedAt: new Date().toISOString(),
      });
      const state = tracker.getCurrentState("session")!;
      expect(state.skillsUsed?.length ?? 0).toBe(adopted ? 1 : 0);
      expect(await StatsAggregator.create(root).record("session", state)).toBe(
        true,
      );
      const stats = JSON.parse(
        fs.readFileSync(path.join(root, "stats.json"), "utf8"),
      );
      expect(stats.skills.sample.usageTurns).toBe(adopted ? 1 : 0);
      expect(stats.skills.sample.adoptedTurns).toBe(adopted ? 1 : 0);
    },
  );

  it("requires a complete successful skill_view response or valid read frontmatter", () => {
    const response = {
      success: true,
      name: "sample",
      path: "/skills/sample/SKILL.md",
      content: markdown,
    };
    expect(
      extractSkillInfo("skill_view", {}, JSON.stringify(response))?.name,
    ).toBe("sample");
    for (const override of [
      { success: false },
      { content: "" },
      { name: " " },
      { review_inspection: true },
    ]) {
      expect(
        extractSkillInfo(
          "skill_view",
          {},
          JSON.stringify({ ...response, ...override }),
        ),
      ).toBeUndefined();
    }
    expect(
      extractSkillInfo("read", { path: response.path }, markdown)?.name,
    ).toBe("sample");
    expect(
      extractSkillInfo(
        "read",
        { path: response.path },
        "---\nname: ' '\n---\n",
      ),
    ).toBeUndefined();
  });

  describe("truncated skill_view responses", () => {
    const longBody = `${markdown}\n${"# Detailed section\nStep instructions and examples.\n".repeat(260)}`;
    const truncateAt8000 = (payload: unknown, withSuffix = true): string => {
      const json = JSON.stringify(payload, null, 2);
      expect(json.length).toBeGreaterThan(8_500);
      return withSuffix
        ? `${json.slice(0, 8_000)}\n…(truncated)…`
        : json.slice(0, 8_000);
    };

    it("extracts a truncated successful skill_view response (with path before or after content)", () => {
      const withPrefixPath = truncateAt8000({
        success: true,
        name: "large-workflow",
        description: "Large synthetic workflow skill.",
        path: "/skills/large-workflow/SKILL.md",
        skill_dir: "/skills/large-workflow",
        content: longBody,
      });
      expect(
        extractSkillInfo(
          "skill_view",
          { name: "large-workflow" },
          withPrefixPath,
        ),
      ).toEqual({
        name: "large-workflow",
        path: "/skills/large-workflow/SKILL.md",
        description: "Large synthetic workflow skill.",
      });

      const withCutoffPath = truncateAt8000(
        {
          success: true,
          name: "large-workflow",
          description: "Large synthetic workflow skill.",
          content: longBody,
          path: "/skills/large-workflow/SKILL.md",
          skill_dir: "/skills/large-workflow",
        },
        false,
      );
      expect(
        extractSkillInfo(
          "skill_view",
          { name: "large-workflow" },
          withCutoffPath,
        ),
      ).toEqual({
        name: "large-workflow",
        path: "",
        description: "Large synthetic workflow skill.",
      });
    });

    it("ignores misleading JSON fragments inside truncated skill content", () => {
      const trickyContent =
        '---\nname: json-example-skill\n---\nExample payload: "success": false, "error": "boom", "review_inspection": true, "file": "ref.md" \\"\n' +
        "Guidance line with escaped backslash \\\\ and details.\n".repeat(220);
      const truncated = truncateAt8000({
        success: true,
        name: "json-example-skill",
        description: "Skill documenting JSON.",
        path: "/skills/json-example-skill/SKILL.md",
        content: trickyContent,
      });
      expect(
        extractSkillInfo(
          "skill_view",
          { name: "json-example-skill" },
          truncated,
        ),
      ).toEqual({
        name: "json-example-skill",
        path: "/skills/json-example-skill/SKILL.md",
        description: "Skill documenting JSON.",
      });
    });

    it("rejects truncated failure, auxiliary file, review_inspection, and call-params-only cases", () => {
      const truncatedFailure = truncateAt8000({
        success: false,
        error: `Failed to read skill: ${"diagnostic detail ".repeat(600)}`,
        name: "large-workflow",
      });
      expect(
        extractSkillInfo(
          "skill_view",
          { name: "large-workflow" },
          truncatedFailure,
        ),
      ).toBeUndefined();

      const truncatedErrorOnly = truncateAt8000({
        error: `Unexpected read error: ${"stack detail ".repeat(800)}`,
        name: "large-workflow",
      });
      expect(
        extractSkillInfo(
          "skill_view",
          { name: "large-workflow" },
          truncatedErrorOnly,
        ),
      ).toBeUndefined();

      const truncatedAuxiliary = truncateAt8000({
        success: true,
        name: "large-workflow",
        file: "references/guide.md",
        content: longBody,
      });
      expect(
        extractSkillInfo(
          "skill_view",
          { name: "large-workflow", file_path: "references/guide.md" },
          truncatedAuxiliary,
        ),
      ).toBeUndefined();
      expect(
        extractSkillInfo("skill_view", {}, truncatedAuxiliary),
      ).toBeUndefined();

      const truncatedWithParamFilePath = truncateAt8000({
        success: true,
        name: "large-workflow",
        path: "/skills/large-workflow/SKILL.md",
        content: longBody,
      });
      expect(
        extractSkillInfo(
          "skill_view",
          { name: "large-workflow", file_path: "references/guide.md" },
          truncatedWithParamFilePath,
        ),
      ).toBeUndefined();

      const truncatedReview = truncateAt8000({
        success: true,
        review_inspection: true,
        name: "large-workflow",
        content: longBody,
      });
      expect(
        extractSkillInfo(
          "skill_view",
          { name: "large-workflow" },
          truncatedReview,
        ),
      ).toBeUndefined();

      // Call params alone without confirmed result success must never count.
      expect(
        extractSkillInfo("skill_view", { name: "large-workflow" }, undefined),
      ).toBeUndefined();
      expect(
        extractSkillInfo("skill_view", { name: "large-workflow" }, ""),
      ).toBeUndefined();
      expect(
        extractSkillInfo(
          "skill_view",
          { name: "large-workflow" },
          `{"name":"large-workflow","content":"${"x".repeat(8_100)}`,
        ),
      ).toBeUndefined();
    });

    it("tracks truncated skill_view loads through SessionTracker tool merge and StatsAggregator with same-turn dedup", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "skill-adoption-"));
      roots.push(root);
      const tracker = SessionTracker.create(root);
      await tracker.preparePromptTurn({
        sessionId: "synthetic-session",
        agentId: "main",
        runId: "turn-truncated",
        input: "run large workflow",
        startedAt: new Date().toISOString(),
      });

      const truncatedSuccess = truncateAt8000({
        success: true,
        name: "large-workflow",
        description: "Large synthetic workflow skill.",
        path: "/skills/large-workflow/SKILL.md",
        skill_dir: "/skills/large-workflow",
        content: longBody,
      });
      const truncatedFailure = truncateAt8000({
        success: false,
        error: `Skill not found: ${"missing-skill ".repeat(700)}`,
      });
      const truncatedAux = truncateAt8000({
        success: true,
        name: "aux-only-skill",
        file: "references/notes.md",
        content: longBody,
      });
      const truncatedReview = truncateAt8000({
        success: true,
        review_inspection: true,
        name: "reviewed-only-skill",
        content: longBody,
      });

      await tracker.mergeTurnAndPersist({
        sessionId: "synthetic-session",
        expectedTurnKey: "turn-truncated",
        data: {
          matchedSkills: [
            "large-workflow",
            "missing-skill",
            "aux-only-skill",
            "reviewed-only-skill",
            "params-only-skill",
          ],
          toolCalls: [
            {
              toolCallId: "call-1",
              name: "skill_view",
              params: { name: "large-workflow" },
              result: truncatedSuccess,
              success: true,
            },
            {
              toolCallId: "call-2",
              name: "skill_view",
              params: { name: "large-workflow" },
              result: truncatedSuccess,
              success: true,
            },
            {
              toolCallId: "call-3",
              name: "skill_view",
              params: { name: "missing-skill" },
              result: truncatedFailure,
              success: true,
            },
            {
              toolCallId: "call-4",
              name: "skill_view",
              params: {
                name: "aux-only-skill",
                file_path: "references/notes.md",
              },
              result: truncatedAux,
              success: true,
            },
            {
              toolCallId: "call-5",
              name: "skill_view",
              params: { name: "reviewed-only-skill" },
              result: truncatedReview,
              success: true,
            },
            {
              toolCallId: "call-6",
              name: "skill_view",
              params: { name: "params-only-skill" },
              result: undefined,
              success: true,
            },
          ],
        },
      });
      await tracker.finalizeTurnFromAgentEnd({
        sessionId: "synthetic-session",
        expectedTurnKey: "turn-truncated",
        endedAt: new Date().toISOString(),
      });

      const state = tracker.getCurrentState("synthetic-session")!;
      expect(state.skillsUsed).toEqual([
        {
          name: "large-workflow",
          path: "/skills/large-workflow/SKILL.md",
          description: "Large synthetic workflow skill.",
        },
      ]);

      expect(
        await StatsAggregator.create(root).record("synthetic-session", state),
      ).toBe(true);
      const stats = JSON.parse(
        fs.readFileSync(path.join(root, "stats.json"), "utf8"),
      );
      expect(stats.schemaVersion).toBe(8);
      expect(stats.skills["large-workflow"].usageTurns).toBe(1);
      expect(stats.skills["large-workflow"].adoptedTurns).toBe(1);
      expect(stats.skills["missing-skill"].usageTurns).toBe(0);
      expect(stats.skills["aux-only-skill"].usageTurns).toBe(0);
      expect(stats.skills["reviewed-only-skill"].usageTurns).toBe(0);
      expect(stats.skills["params-only-skill"].usageTurns).toBe(0);
    });
  });
});
