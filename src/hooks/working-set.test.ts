import {
  ctx,
  event,
  currentOpenClawMetadata,
  createBundledSkillFixture,
  writeSkill,
  createTopicFlowHarness,
} from "./routing.test-helper.js";
import {
  SKILL_HARNESS_SYSTEM_CONTEXT,
  parseLogReceipt,
} from "./handlers.test-helper.js";
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { logger } from "../api.js";
import { SKILL_HARNESS_SYSTEM_CONTEXT as BASE_SKILL_HARNESS_SYSTEM_CONTEXT } from "./system-context.js";

import { emitAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";

vi.mock("openclaw/plugin-sdk/agent-harness-runtime", () => ({
  emitAgentEvent: vi.fn(),
}));

describe("working-set context", () => {
  it("appends the working-set skill list into appendSystemContext on prompt build turns", async () => {
    const getWorkingSetSkills = vi.fn().mockResolvedValue(["skill-harness"]);
    const { handlers } = createTopicFlowHarness({
      historicalIntents: [],
      bundledSkillsDir: createBundledSkillFixture(),
      getWorkingSetSkills,
    });

    const result = await handlers.onBeforePromptBuild(
      {
        prompt: "unrelated message",
        messages: [{ role: "user", content: "unrelated message" }],
      } as never,
      ctx,
    );

    expect(getWorkingSetSkills).toHaveBeenCalledWith("main");
    expect(result?.appendSystemContext).toContain(SKILL_HARNESS_SYSTEM_CONTEXT);
    expect(result?.appendSystemContext).toContain(
      "### Using Skill Harness context",
    );
    expect(result?.appendSystemContext).toContain("### Working set skills");
    expect(result?.appendSystemContext).toContain(
      "When relevant, load with skill_view before proceeding:",
    );
    expect(result?.appendSystemContext).toContain("\n- skill-harness:");
  });

  it("logs a count-only receipt when working-set static context is emitted", async () => {
    const getWorkingSetSkills = vi.fn().mockResolvedValue(["skill-harness"]);
    const info = vi.spyOn(logger, "debug").mockImplementation(() => undefined);
    const { handlers } = createTopicFlowHarness({
      historicalIntents: [],
      bundledSkillsDir: createBundledSkillFixture(),
      getWorkingSetSkills,
    });

    await handlers.onBeforePromptBuild(
      {
        prompt: "unrelated message",
        messages: [{ role: "user", content: "unrelated message" }],
      } as never,
      ctx,
    );

    const receipts = info.mock.calls.filter(([message]) =>
      message.startsWith("working-set skills static context emitted "),
    );
    expect(receipts.map(parseLogReceipt)).toEqual([
      [
        "working-set skills static context emitted",
        {
          workingSetSkillCount: 1,
          staticHeader: true,
          workingSetList: true,
        },
      ],
    ]);
  });

  it("does not log an emission receipt when no working-set skills resolve", async () => {
    const info = vi.spyOn(logger, "debug").mockImplementation(() => undefined);
    const { handlers } = createTopicFlowHarness({
      historicalIntents: [],
      bundledSkillsDir: "",
      getWorkingSetSkills: vi.fn().mockResolvedValue([]),
    });

    await handlers.onBeforePromptBuild(
      {
        prompt: "unrelated message",
        messages: [{ role: "user", content: "unrelated message" }],
      } as never,
      ctx,
    );

    expect(
      info.mock.calls.filter(([message]) =>
        message.startsWith("working-set skills static context emitted "),
      ),
    ).toEqual([]);
  });

  it("automatically appends direct and nested workspace skills when the working set is empty", async () => {
    const tmp = fs.mkdtempSync(
      path.join(os.tmpdir(), "hook-workspace-skills-"),
    );
    const stateDir = path.join(tmp, "state");
    const workspaceDir = path.join(tmp, "workspace");
    writeSkill(
      path.join(workspaceDir, "skills"),
      "direct",
      "Direct workspace skill.",
    );
    writeSkill(
      path.join(workspaceDir, "skills", "groups", "deep"),
      "nested",
      "Nested workspace skill.",
    );
    const getWorkingSetSkills = vi.fn().mockResolvedValue([]);
    const { handlers } = createTopicFlowHarness({
      historicalIntents: [],
      api: {
        runtime: {
          state: { resolveStateDir: () => stateDir },
          agent: { resolveAgentWorkspaceDir: () => workspaceDir },
        } as never,
      },
      bundledSkillsDir: "",
      getWorkingSetSkills,
    });

    const result = await handlers.onBeforePromptBuild(
      {
        prompt: "unrelated message",
        messages: [{ role: "user", content: "unrelated message" }],
      } as never,
      ctx,
    );
    const systemContext = result?.appendSystemContext ?? "";

    expect(getWorkingSetSkills).toHaveBeenCalledWith("main");
    expect(systemContext).toContain("### Working set skills");
    expect(systemContext).toContain("\n- direct:");
    expect(systemContext).toContain("Direct workspace skill.");
    expect(systemContext).toContain("\n- nested:");
    expect(systemContext).toContain("Nested workspace skill.");
  });

  it("omits workspace skills when skills.includeWorkspaceSkills is false", async () => {
    const tmp = fs.mkdtempSync(
      path.join(os.tmpdir(), "hook-suppress-workspace-skills-"),
    );
    const stateDir = path.join(tmp, "state");
    const workspaceDir = path.join(tmp, "workspace");
    writeSkill(
      path.join(workspaceDir, "skills"),
      "suppressed-workspace-skill",
      "Workspace skill to suppress.",
    );
    const getWorkingSetSkills = vi.fn().mockResolvedValue([]);
    const { handlers } = createTopicFlowHarness({
      historicalIntents: [],
      configRaw: {
        skills: { includeWorkspaceSkills: false },
      },
      api: {
        runtime: {
          state: { resolveStateDir: () => stateDir },
          agent: { resolveAgentWorkspaceDir: () => workspaceDir },
        } as never,
      },
      bundledSkillsDir: "",
      getWorkingSetSkills,
    });

    const result = await handlers.onBeforePromptBuild(
      {
        prompt: "unrelated message",
        messages: [{ role: "user", content: "unrelated message" }],
      } as never,
      ctx,
    );
    const systemContext = result?.appendSystemContext ?? "";

    expect(systemContext).not.toContain("suppressed-workspace-skill");
    expect(systemContext).not.toContain("### Working set skills");
  });

  it.each([
    [true, true, false],
    [true, false, false],
    [false, true, false],
    [false, false, false],
    [true, true, true],
    [true, false, true],
    [false, true, true],
    [false, false, true],
  ])(
    "uses the winning source with workspace=%s workshop=%s explicit=%s",
    async (includeWorkspaceSkills, includeWorkshopSkills, explicit) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hook-winner-"));
      try {
        const stateDir = path.join(tmp, "state");
        const workspaceDir = path.join(tmp, "workspace");
        writeSkill(
          path.join(workspaceDir, "skills"),
          "duplicate",
          "Workspace loses.",
        );
        writeSkill(
          path.join(stateDir, "agents", "main", "agent", "workshop-skills"),
          "duplicate",
          "Workshop wins.",
        );
        const { handlers } = createTopicFlowHarness({
          historicalIntents: [],
          configRaw: {
            skills: { includeWorkspaceSkills, includeWorkshopSkills },
          },
          api: {
            runtime: {
              state: { resolveStateDir: () => stateDir },
              agent: { resolveAgentWorkspaceDir: () => workspaceDir },
            } as never,
          },
          bundledSkillsDir: "",
          getWorkingSetSkills: vi
            .fn()
            .mockResolvedValue(explicit ? ["duplicate"] : []),
        });
        const result = await handlers.onBeforePromptBuild(
          {
            prompt: "unrelated",
            messages: [{ role: "user", content: "unrelated" }],
          } as never,
          ctx,
        );
        const context = result?.appendSystemContext ?? "";
        expect(context).not.toContain("Workspace loses.");
        expect(context.includes("Workshop wins.")).toBe(
          includeWorkshopSkills || explicit,
        );
        expect((context.match(/^- duplicate:/gm) ?? []).length).toBe(
          includeWorkshopSkills || explicit ? 1 : 0,
        );
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it("automatically appends agent workshop skills when skills.includeWorkshopSkills is default", async () => {
    const tmp = fs.mkdtempSync(
      path.join(os.tmpdir(), "hook-workshop-skills-default-"),
    );
    const stateDir = path.join(tmp, "state");
    const workspaceDir = path.join(tmp, "workspace");
    writeSkill(
      path.join(stateDir, "agents", "main", "agent", "workshop-skills"),
      "agent-workshop-skill",
      "Workshop skill description.",
    );
    const getWorkingSetSkills = vi.fn().mockResolvedValue([]);
    const { handlers } = createTopicFlowHarness({
      historicalIntents: [],
      configRaw: {
        skills: { includeWorkspaceSkills: false },
      },
      api: {
        runtime: {
          state: { resolveStateDir: () => stateDir },
          agent: { resolveAgentWorkspaceDir: () => workspaceDir },
        } as never,
      },
      bundledSkillsDir: "",
      getWorkingSetSkills,
    });

    const result = await handlers.onBeforePromptBuild(
      {
        prompt: "unrelated message",
        messages: [{ role: "user", content: "unrelated message" }],
      } as never,
      ctx,
    );
    const systemContext = result?.appendSystemContext ?? "";

    expect(systemContext).toContain("### Working set skills");
    expect(systemContext).toContain("\n- agent-workshop-skill:");
    expect(systemContext).toContain("Workshop skill description.");
  });

  it("omits agent workshop skills when skills.includeWorkshopSkills is false", async () => {
    const tmp = fs.mkdtempSync(
      path.join(os.tmpdir(), "hook-suppress-workshop-skills-"),
    );
    const stateDir = path.join(tmp, "state");
    const workspaceDir = path.join(tmp, "workspace");
    writeSkill(
      path.join(stateDir, "agents", "main", "agent", "workshop-skills"),
      "suppressed-workshop-skill",
      "Workshop skill to suppress.",
    );
    const getWorkingSetSkills = vi.fn().mockResolvedValue([]);
    const { handlers } = createTopicFlowHarness({
      historicalIntents: [],
      configRaw: {
        skills: {
          includeWorkspaceSkills: false,
          includeWorkshopSkills: false,
        },
      },
      api: {
        runtime: {
          state: { resolveStateDir: () => stateDir },
          agent: { resolveAgentWorkspaceDir: () => workspaceDir },
        } as never,
      },
      bundledSkillsDir: "",
      getWorkingSetSkills,
    });

    const result = await handlers.onBeforePromptBuild(
      {
        prompt: "unrelated message",
        messages: [{ role: "user", content: "unrelated message" }],
      } as never,
      ctx,
    );
    const systemContext = result?.appendSystemContext ?? "";

    expect(systemContext).not.toContain("suppressed-workshop-skill");
    expect(systemContext).not.toContain("### Working set skills");
  });

  it("refreshes the live agent-first working set before static injection for agents excluded from dynamic routing", async () => {
    const tmp = fs.mkdtempSync(
      path.join(os.tmpdir(), "hook-live-working-set-refresh-"),
    );
    const stateDir = path.join(tmp, "state");
    const workspaceDir = path.join(tmp, "workspace");
    writeSkill(
      path.join(stateDir, "skills"),
      "agent-first-v1",
      "First live agent skill.",
    );
    writeSkill(
      path.join(stateDir, "skills"),
      "shared-default-v1",
      "First live default skill.",
    );
    writeSkill(
      path.join(stateDir, "skills"),
      "agent-first-v2",
      "Second live agent skill.",
    );
    writeSkill(
      path.join(stateDir, "skills"),
      "shared-default-v2",
      "Second live default skill.",
    );
    writeSkill(
      path.join(workspaceDir, "skills"),
      "workspace-only",
      "Workspace skill appended after the working set.",
    );
    const liveWorkingSets = [
      ["agent-first-v1", "shared-default-v1"],
      ["agent-first-v2", "shared-default-v2"],
    ];
    let liveWorkingSetIndex = -1;
    const refreshLiveConfigFromRuntime = vi.fn(() => {
      liveWorkingSetIndex += 1;
    });
    const getWorkingSetSkills = vi.fn(
      () => liveWorkingSets[liveWorkingSetIndex] ?? [],
    );
    const { handlers, classifier } = createTopicFlowHarness({
      historicalIntents: [],
      configRaw: { routing: { scope: { agents: ["other"] } } },
      api: {
        runtime: {
          state: { resolveStateDir: () => stateDir },
          agent: { resolveAgentWorkspaceDir: () => workspaceDir },
        } as never,
      },
      bundledSkillsDir: "",
      getWorkingSetSkills,
      refreshLiveConfigFromRuntime,
    });

    try {
      const first = await handlers.onBeforePromptBuild(event, ctx);
      const second = await handlers.onBeforePromptBuild(event, ctx);
      const names = (result: typeof first) =>
        Array.from(
          (
            result?.appendSystemContext?.split(
              "### Working set skills\n\n",
            )[1] ?? ""
          ).matchAll(/^- ([^:\n]+)(?::|$)/gm),
          (match) => match[1],
        );

      expect(refreshLiveConfigFromRuntime).toHaveBeenCalledTimes(2);
      expect(getWorkingSetSkills).toHaveBeenNthCalledWith(1, "main");
      expect(getWorkingSetSkills).toHaveBeenNthCalledWith(2, "main");
      expect(names(first)).toEqual([
        "agent-first-v1",
        "shared-default-v1",
        "workspace-only",
      ]);
      expect(names(second)).toEqual([
        "agent-first-v2",
        "shared-default-v2",
        "workspace-only",
      ]);
      expect(first?.appendSystemContext).toContain("### Working set skills");
      expect(classifier).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("does not disclose outer prompt-build failure details", async () => {
    const failure = new Error("private runtime configuration detail");
    failure.name = "private-session-identifier";
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const { handlers } = createTopicFlowHarness({
      historicalIntents: [],
      refreshLiveConfigFromRuntime: vi.fn(() => {
        throw failure;
      }),
    });

    await handlers.onBeforePromptBuild(event, ctx);

    const receipt = warn.mock.calls.find(([message]) =>
      message.startsWith("before_prompt_build hook error "),
    );
    expect(parseLogReceipt(receipt)).toEqual([
      "before_prompt_build hook error",
      { errorType: "Error", staticContextAvailable: false },
    ]);
    expect(JSON.stringify(receipt)).not.toContain(failure.message);
    expect(JSON.stringify(receipt)).not.toContain(failure.name);
  });

  it("unions working-set skills with workspace skills using workspace winners and working-set-first order", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hook-skill-union-"));
    const stateDir = path.join(tmp, "state");
    const workspaceDir = path.join(tmp, "workspace");
    writeSkill(
      path.join(stateDir, "skills"),
      "explicit-only",
      "Explicit-only managed skill.",
    );
    writeSkill(
      path.join(stateDir, "skills"),
      "shared",
      "Lower-precedence explicit copy.",
    );
    writeSkill(
      path.join(workspaceDir, "skills"),
      "shared",
      "Workspace shared winner.",
    );
    writeSkill(
      path.join(workspaceDir, "skills"),
      "workspace-only",
      "Workspace-only skill.",
    );
    const getWorkingSetSkills = vi
      .fn()
      .mockResolvedValue(["explicit-only", "shared"]);
    const { handlers } = createTopicFlowHarness({
      historicalIntents: [],
      api: {
        runtime: {
          state: { resolveStateDir: () => stateDir },
          agent: { resolveAgentWorkspaceDir: () => workspaceDir },
        } as never,
      },
      bundledSkillsDir: "",
      getWorkingSetSkills,
    });

    const result = await handlers.onBeforePromptBuild(
      {
        prompt: "unrelated message",
        messages: [{ role: "user", content: "unrelated message" }],
      } as never,
      ctx,
    );
    const systemContext = result?.appendSystemContext ?? "";
    const renderedNames = Array.from(
      (systemContext.split("### Working set skills\n\n")[1] ?? "").matchAll(
        /^- ([^:\n]+)(?::|$)/gm,
      ),
      (match) => match[1],
    );

    expect(systemContext).toContain("\n- explicit-only:");
    expect(systemContext).toContain("\n- workspace-only:");
    expect(systemContext.match(/^- shared:/gm)).toHaveLength(1);
    expect(systemContext).toContain("Workspace shared winner.");
    expect(systemContext).not.toContain("Lower-precedence explicit copy.");
    expect(renderedNames).toEqual([
      "explicit-only",
      "shared",
      "workspace-only",
    ]);
  });

  it("keeps workspace skills when working-set retrieval fails", async () => {
    const failure = new Error("private working-set lookup detail");
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const tmp = fs.mkdtempSync(
      path.join(os.tmpdir(), "hook-skill-explicit-fail-"),
    );
    const stateDir = path.join(tmp, "state");
    const workspaceDir = path.join(tmp, "workspace");
    writeSkill(
      path.join(workspaceDir, "skills"),
      "workspace-only",
      "Workspace fallback skill.",
    );
    const { handlers } = createTopicFlowHarness({
      historicalIntents: [],
      api: {
        runtime: {
          state: { resolveStateDir: () => stateDir },
          agent: { resolveAgentWorkspaceDir: () => workspaceDir },
        } as never,
      },
      bundledSkillsDir: "",
      getWorkingSetSkills: vi.fn().mockRejectedValue(failure),
    });

    try {
      const result = await handlers.onBeforePromptBuild(event, ctx);

      expect(result?.appendSystemContext).toContain("\n- workspace-only:");
      expect(result?.appendSystemContext).toContain(
        "Workspace fallback skill.",
      );
      const receipt = warn.mock.calls.find(([message]) =>
        message.startsWith("failed to retrieve working-set agent skill names "),
      );
      expect(parseLogReceipt(receipt)).toEqual([
        "failed to retrieve working-set agent skill names",
        { errorType: "Error", workingSetSkillCount: 0 },
      ]);
      expect(JSON.stringify(receipt)).not.toContain(failure.message);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps workspace skills when working-set resolution fails", async () => {
    const failure = new Error("private working-set resolver detail");
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const tmp = fs.mkdtempSync(
      path.join(os.tmpdir(), "hook-skill-resolve-fail-"),
    );
    const stateDir = path.join(tmp, "state");
    const workspaceDir = path.join(tmp, "workspace");
    writeSkill(
      path.join(workspaceDir, "skills"),
      "workspace-only",
      "Workspace resolver fallback skill.",
    );
    const resolveAgentWorkspaceDir = vi
      .fn()
      .mockImplementationOnce(() => {
        throw failure;
      })
      .mockReturnValue(workspaceDir);
    const { handlers } = createTopicFlowHarness({
      historicalIntents: [],
      api: {
        runtime: {
          state: { resolveStateDir: () => stateDir },
          agent: { resolveAgentWorkspaceDir },
        } as never,
      },
      bundledSkillsDir: "",
      getWorkingSetSkills: vi.fn().mockResolvedValue(["missing-explicit"]),
    });

    try {
      const result = await handlers.onBeforePromptBuild(event, ctx);

      expect(result?.appendSystemContext).toContain("\n- workspace-only:");
      expect(result?.appendSystemContext).toContain(
        "Workspace resolver fallback skill.",
      );
      const receipt = warn.mock.calls.find(([message]) =>
        message.startsWith("failed to resolve working-set agent skills "),
      );
      expect(parseLogReceipt(receipt)).toEqual([
        "failed to resolve working-set agent skills",
        { errorType: "Error", workingSetSkillCount: 1 },
      ]);
      expect(JSON.stringify(receipt)).not.toContain(failure.message);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps working-set skills when workspace inventory resolution fails", async () => {
    const failure = new Error("private workspace resolver detail");
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const tmp = fs.mkdtempSync(
      path.join(os.tmpdir(), "hook-skill-workspace-fail-"),
    );
    const stateDir = path.join(tmp, "state");
    const workspaceDir = path.join(tmp, "workspace");
    writeSkill(
      path.join(stateDir, "skills"),
      "explicit-only",
      "Explicit fallback skill.",
    );
    const resolveAgentWorkspaceDir = vi
      .fn()
      .mockReturnValueOnce(workspaceDir)
      .mockImplementation(() => {
        throw failure;
      });
    const { handlers } = createTopicFlowHarness({
      historicalIntents: [],
      api: {
        runtime: {
          state: { resolveStateDir: () => stateDir },
          agent: { resolveAgentWorkspaceDir },
        } as never,
      },
      bundledSkillsDir: "",
      getWorkingSetSkills: vi.fn().mockResolvedValue(["explicit-only"]),
    });

    try {
      const result = await handlers.onBeforePromptBuild(event, ctx);

      expect(result?.appendSystemContext).toContain("\n- explicit-only:");
      expect(result?.appendSystemContext).toContain("Explicit fallback skill.");
      const receipt = warn.mock.calls.find(([message]) =>
        message.startsWith("failed to resolve workspace agent skills "),
      );
      expect(parseLogReceipt(receipt)).toEqual([
        "failed to resolve workspace agent skills",
        { errorType: "Error", workspaceSkillCount: 0 },
      ]);
      expect(JSON.stringify(receipt)).not.toContain(failure.message);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("does not disclose outer working-set formatting failures", async () => {
    const failure = new Error("private formatter detail");
    const info = vi.spyOn(logger, "debug").mockImplementationOnce(() => {
      throw failure;
    });
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hook-skill-log-fail-"));
    const workspaceDir = path.join(tmp, "workspace");
    writeSkill(
      path.join(workspaceDir, "skills"),
      "workspace-only",
      "Workspace skill.",
    );
    const { handlers } = createTopicFlowHarness({
      historicalIntents: [],
      api: {
        runtime: {
          state: { resolveStateDir: () => path.join(tmp, "state") },
          agent: { resolveAgentWorkspaceDir: () => workspaceDir },
        } as never,
      },
      bundledSkillsDir: "",
    });

    try {
      await handlers.onBeforePromptBuild(event, ctx);

      expect(info).toHaveBeenCalled();
      const receipt = warn.mock.calls.find(([message]) =>
        message.startsWith(
          "failed to resolve working-set agent skills for prompt build ",
        ),
      );
      expect(parseLogReceipt(receipt)).toEqual([
        "failed to resolve working-set agent skills for prompt build",
        { errorType: "Error", workingSetSkillCount: 0 },
      ]);
      expect(JSON.stringify(receipt)).not.toContain(failure.message);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("injects only the workspace skills resolved for each agent", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hook-agent-skills-"));
    const stateDir = path.join(tmp, "state");
    const mainWorkspace = path.join(tmp, "main-workspace");
    const librarianWorkspace = path.join(tmp, "librarian-workspace");
    writeSkill(
      path.join(mainWorkspace, "skills"),
      "main-only",
      "Main workspace skill.",
    );
    writeSkill(
      path.join(librarianWorkspace, "skills"),
      "librarian-only",
      "Librarian workspace skill.",
    );
    const getWorkingSetSkills = vi.fn().mockResolvedValue([]);
    const resolveAgentWorkspaceDir = vi.fn(
      (_config: unknown, agentId: string) =>
        agentId === "librarian" ? librarianWorkspace : mainWorkspace,
    );
    const { handlers } = createTopicFlowHarness({
      historicalIntents: [],
      api: {
        runtime: {
          state: { resolveStateDir: () => stateDir },
          agent: { resolveAgentWorkspaceDir },
        } as never,
      },
      bundledSkillsDir: "",
      getWorkingSetSkills,
    });

    const mainResult = await handlers.onBeforePromptBuild(
      {
        prompt: "main request",
        messages: [{ role: "user", content: "main request" }],
      } as never,
      ctx,
    );
    const librarianResult = await handlers.onBeforePromptBuild(
      {
        prompt: "librarian request",
        messages: [{ role: "user", content: "librarian request" }],
      } as never,
      {
        ...ctx,
        agentId: "librarian",
        sessionId: "librarian-session",
        sessionKey: "agent:librarian:direct:123",
      },
    );
    const mainContext = mainResult?.appendSystemContext ?? "";
    const librarianContext = librarianResult?.appendSystemContext ?? "";
    const mainSkillPath = path.join(
      mainWorkspace,
      "skills",
      "main-only",
      "SKILL.md",
    );
    const librarianSkillPath = path.join(
      librarianWorkspace,
      "skills",
      "librarian-only",
      "SKILL.md",
    );

    expect(mainContext).toContain("\n- main-only:");
    expect(mainContext).not.toContain("\n- librarian-only:");
    expect(librarianContext).toContain("\n- librarian-only:");
    expect(librarianContext).not.toContain("\n- main-only:");
    expect(resolveAgentWorkspaceDir).toHaveBeenCalledWith(
      expect.anything(),
      "main",
      expect.anything(),
    );
    expect(resolveAgentWorkspaceDir).toHaveBeenCalledWith(
      expect.anything(),
      "librarian",
      expect.anything(),
    );
  });

  it("injects static working-set skill context for agents excluded from intent analysis", async () => {
    const getWorkingSetSkills = vi.fn().mockReturnValue(["skill-harness"]);
    const classifier = vi.fn();
    const { handlers } = createTopicFlowHarness({
      historicalIntents: [],
      configRaw: { routing: { scope: { agents: ["main"] } } },
      classifier,
      bundledSkillsDir: createBundledSkillFixture(),
      getWorkingSetSkills,
    });

    const result = await handlers.onBeforePromptBuild(
      {
        prompt: "find the relevant skill",
        messages: [{ role: "user", content: "find the relevant skill" }],
      } as never,
      {
        ...ctx,
        agentId: "librarian",
        sessionKey: "agent:librarian:direct:123",
      },
    );

    expect(getWorkingSetSkills).toHaveBeenCalledWith("librarian");
    expect(result?.appendSystemContext).toContain(
      BASE_SKILL_HARNESS_SYSTEM_CONTEXT,
    );
    expect(result?.appendSystemContext).not.toContain(
      "### Using Skill Harness context",
    );
    expect(result?.appendSystemContext).toContain("### Working set skills");
    expect(classifier).not.toHaveBeenCalled();
  });
});
