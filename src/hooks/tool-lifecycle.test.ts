import {
  defaultTracker,
  defaultStatsAggregator,
  parseLogReceipt,
  createHandlers,
  createMockReviewScheduler,
  bindAssociation,
  seedAssociation,
  mockExactTurnMerge,
  createExactTurnToolHarness,
} from "./handlers.test-helper.js";
import { describe, expect, it, vi } from "vitest";
import path from "node:path";
import { logger } from "../api.js";

import { emitAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";
import { ToolFallbackRegistry } from "./tool-fallback-registry.js";

vi.mock("openclaw/plugin-sdk/agent-harness-runtime", () => ({
  emitAgentEvent: vi.fn(),
}));

describe("tracked tool lifecycle", () => {
  it("evicts the oldest completed tool IDs and frees the rest on session end", async () => {
    const sessionId = "recorded-tools";
    const turnKey = "recorded-tools-turn";
    const turnAssociations = seedAssociation(sessionId, turnKey);
    const { merge } = mockExactTurnMerge();
    const handlers = createHandlers({}, { turnAssociations });
    const trackerCleanup = vi
      .spyOn(defaultTracker, "cleanup")
      .mockImplementation(() => {});
    vi.spyOn(defaultTracker, "cleanupExpired").mockReturnValue(0);
    const ctx = { sessionId };
    const tool = (id: number) => ({
      toolCallId: `tool-${id}`,
      toolName: "exec",
      params: {},
      result: "ok",
    });
    for (let id = 0; id <= 4096; id++) {
      await handlers.onAfterToolCall(tool(id), ctx);
    }
    expect(merge).toHaveBeenCalledTimes(4097);
    await handlers.onAfterToolCall(tool(4096), ctx);
    expect(merge).toHaveBeenCalledTimes(4097);
    await handlers.onAfterToolCall(tool(0), ctx);
    expect(merge).toHaveBeenCalledTimes(4098);
    await handlers.onSessionEnd({ sessionId, messageCount: 0 }, ctx);
    expect(trackerCleanup).toHaveBeenCalledWith(sessionId, {
      deleteFile: false,
    });
    await handlers.onAfterToolCall(tool(4095), ctx);
    expect(merge).toHaveBeenCalledTimes(4098);
    // Recreate the handler's session association while keeping its deduplication cache.
    bindAssociation(turnAssociations, { sessionId, turnKey });
    await handlers.onAfterToolCall(tool(4095), ctx);
    expect(merge).toHaveBeenCalledTimes(4099);
    await handlers.disposePromptWork();
  });

  it("does not record tool calls without a session id", async () => {
    const resolveCurrentSessionId = vi.spyOn(
      defaultTracker,
      "resolveCurrentSessionId",
    );
    const mergeTurn = vi.spyOn(defaultTracker, "mergeTurnAndPersist");

    await createHandlers().onAfterToolCall(
      {
        toolName: "read",
        params: {},
        result: "ok",
        durationMs: 1,
      } as never,
      {},
    );

    expect(resolveCurrentSessionId).not.toHaveBeenCalled();
    expect(mergeTurn).not.toHaveBeenCalled();
  });

  it("does not record tool calls before intent data exists", async () => {
    vi.spyOn(defaultTracker, "resolveCurrentSessionId").mockReturnValue(
      undefined,
    );
    const mergeTurn = vi.spyOn(defaultTracker, "mergeTurnAndPersist");

    await createHandlers().onAfterToolCall(
      {
        toolName: "read",
        params: {},
        result: "ok",
        durationMs: 1,
      } as never,
      { sessionId: "session-without-intent" },
    );

    expect(defaultTracker.resolveCurrentSessionId).not.toHaveBeenCalled();
    expect(mergeTurn).not.toHaveBeenCalled();
  });

  it("attributes a late tool result by canonical session key without reading current state", async () => {
    const sessionKey = "agent:main:direct:123";
    const turnAssociations = seedAssociation(
      "session-1",
      "run-1",
      undefined,
      sessionKey,
    );
    const resolveCurrentSessionId = vi.spyOn(
      defaultTracker,
      "resolveCurrentSessionId",
    );
    const { merge } = mockExactTurnMerge();

    await createHandlers({}, { turnAssociations }).onAfterToolCall(
      {
        toolName: "read",
        params: { path: "/safe/file" },
        result: "ok",
        durationMs: 1,
      } as never,
      { sessionKey },
    );

    expect(merge).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "session-1",
        expectedTurnKey: "run-1",
      }),
    );
    expect(resolveCurrentSessionId).not.toHaveBeenCalled();
  });

  it("records skill metadata from full read output while storing truncated tool output", async () => {
    const sessionKey = "agent:main:discord:channel:1490722656197152878";
    const { handlers, record } = createExactTurnToolHarness({ sessionKey });
    const longSkillOutput = `---
name: skill-harness
description: "Maintain Skill Harness intents on demand and inspect runtime health."
---

# Skill Harness`;

    await handlers.onAfterToolCall(
      {
        toolName: "read",
        params: { path: "/skills/skill-harness/SKILL.md" },
        result: longSkillOutput,
        durationMs: 1,
      } as never,
      { sessionKey },
    );

    expect(record).toHaveBeenCalledWith(
      "session-1",
      expect.objectContaining({
        current: expect.objectContaining({
          skillsUsed: [
            expect.objectContaining({
              name: "skill-harness",
              path: "/skills/skill-harness/SKILL.md",
            }),
          ],
          toolCalls: [
            expect.objectContaining({
              result: longSkillOutput.slice(0, 200),
            }),
          ],
        }),
      }),
    );
  });

  it("records skill metadata from successful skill_view output", async () => {
    const sessionKey = "agent:main:discord:channel:1490722656197152878";
    const { handlers, record } = createExactTurnToolHarness({ sessionKey });
    const skillViewOutput = JSON.stringify({
      success: true,
      name: "skill-harness",
      description: "Harness skills.",
      content: "# Skill Harness\nFull skill instructions.",
      path: "/skills/skill-harness/SKILL.md",
      skill_dir: "/skills/skill-harness",
    });

    await handlers.onAfterToolCall(
      {
        toolName: "skill_view",
        params: { name: "skill-harness" },
        result: skillViewOutput,
        durationMs: 1,
      } as never,
      { sessionKey },
    );

    expect(record).toHaveBeenCalledWith(
      "session-1",
      expect.objectContaining({
        current: expect.objectContaining({
          skillsUsed: [
            expect.objectContaining({
              name: "skill-harness",
              path: "/skills/skill-harness/SKILL.md",
              description: "Harness skills.",
            }),
          ],
          toolCalls: [
            expect.objectContaining({
              name: "skill_view",
              success: true,
              error: undefined,
            }),
          ],
        }),
      }),
    );
  });

  it("records result-level skill tool failures as explicit failures", async () => {
    const sessionKey = "agent:main:discord:channel:1490722656197152878";
    const { handlers, record } = createExactTurnToolHarness({ sessionKey });
    const failureOutput = JSON.stringify({
      success: false,
      error: "Skill not found: missing-skill",
    });

    await handlers.onAfterToolCall(
      {
        toolName: "skill_view",
        params: { name: "missing-skill" },
        result: failureOutput,
        durationMs: 1,
      } as never,
      { sessionKey },
    );

    expect(record).toHaveBeenCalledWith(
      "session-1",
      expect.objectContaining({
        current: expect.objectContaining({
          skillsUsed: undefined,
          toolCalls: [
            expect.objectContaining({
              name: "skill_view",
              success: false,
              result: undefined,
              error: failureOutput,
            }),
          ],
        }),
      }),
    );
  });

  it("does not treat read file content containing success false as a tool failure", async () => {
    const sessionKey = "agent:main:discord:channel:1490722656197152878";
    const { handlers, record } = createExactTurnToolHarness({ sessionKey });
    const fileContent = JSON.stringify({ success: false, value: "fixture" });

    await handlers.onAfterToolCall(
      {
        toolName: "read",
        params: { path: "/repo/fixture.json" },
        result: fileContent,
        durationMs: 1,
      } as never,
      { sessionKey },
    );

    expect(record).toHaveBeenCalledWith(
      "session-1",
      expect.objectContaining({
        current: expect.objectContaining({
          toolCalls: [
            expect.objectContaining({
              name: "read",
              success: true,
              result: fileContent,
              error: undefined,
            }),
          ],
        }),
      }),
    );
  });

  it("records skill metadata from persisted tool results when after_tool_call is unavailable", async () => {
    const sessionKey = "agent:main:discord:direct:529296776637972480";
    const { handlers, record } = createExactTurnToolHarness({ sessionKey });
    const skillOutput = `---
name: tokyo
description: Navigate Tokyo.
---

# Tokyo`;

    await handlers.onBeforeToolCall(
      {
        toolName: "read",
        params: { path: "/home/ani/.openclaw/skills/tokyo/SKILL.md" },
        toolCallId: "call-read-tokyo",
      } as never,
      {
        sessionKey,
        toolName: "read",
        toolCallId: "call-read-tokyo",
      } as never,
    );
    handlers.onToolResultPersist(
      {
        toolName: "read",
        toolCallId: "call-read-tokyo",
        message: {
          role: "toolResult",
          content: [{ type: "text", text: skillOutput }],
        },
      } as never,
      {
        sessionKey,
        toolName: "read",
        toolCallId: "call-read-tokyo",
      } as never,
    );

    expect(record).not.toHaveBeenCalled();
    await handlers.onBeforeAgentFinalize(
      { messages: [] } as never,
      { sessionKey } as never,
    );

    expect(record).toHaveBeenCalledWith(
      "session-1",
      expect.objectContaining({
        current: expect.objectContaining({
          skillsUsed: [
            expect.objectContaining({
              name: "tokyo",
              path: "/home/ani/.openclaw/skills/tokyo/SKILL.md",
            }),
          ],
          toolCalls: [
            expect.objectContaining({
              name: "read",
              result: skillOutput.slice(0, 200),
            }),
          ],
        }),
      }),
    );
  });

  it("records persisted result-level failures as explicit failures", async () => {
    const sessionKey = "agent:main:discord:direct:529296776637972480";
    const { handlers, record } = createExactTurnToolHarness({ sessionKey });
    const failureOutput = JSON.stringify({
      success: false,
      error: "query or at least one filter is required",
    });

    await handlers.onBeforeToolCall(
      {
        toolName: "skill_search",
        params: {},
        toolCallId: "call-search-failure",
      } as never,
      {
        sessionKey,
        toolName: "skill_search",
        toolCallId: "call-search-failure",
      } as never,
    );
    handlers.onToolResultPersist(
      {
        toolName: "skill_search",
        toolCallId: "call-search-failure",
        message: {
          role: "toolResult",
          content: [{ type: "text", text: failureOutput }],
        },
      } as never,
      {
        sessionKey,
        toolName: "skill_search",
        toolCallId: "call-search-failure",
      } as never,
    );

    expect(record).not.toHaveBeenCalled();
    await handlers.onBeforeAgentFinalize(
      { messages: [] } as never,
      { sessionKey } as never,
    );

    expect(record).toHaveBeenCalledWith(
      "session-1",
      expect.objectContaining({
        current: expect.objectContaining({
          skillsUsed: undefined,
          toolCalls: [
            expect.objectContaining({
              name: "skill_search",
              success: false,
              result: undefined,
              error: failureOutput,
            }),
          ],
        }),
      }),
    );
  });

  it("does not double-record a persisted tool result when after_tool_call also arrives", async () => {
    const sessionKey = "agent:main:discord:direct:529296776637972480";
    const { handlers, record } = createExactTurnToolHarness({ sessionKey });

    await handlers.onBeforeToolCall(
      {
        toolName: "read",
        params: { path: "/home/ani/.openclaw/skills/tokyo/SKILL.md" },
        toolCallId: "call-read-tokyo",
      } as never,
      {
        sessionKey,
        toolName: "read",
        toolCallId: "call-read-tokyo",
      } as never,
    );
    handlers.onToolResultPersist(
      {
        toolName: "read",
        toolCallId: "call-read-tokyo",
        message: { role: "toolResult", content: "ok" },
      } as never,
      {
        sessionKey,
        toolName: "read",
        toolCallId: "call-read-tokyo",
      } as never,
    );
    await handlers.onBeforeAgentFinalize(
      { messages: [] } as never,
      { sessionKey } as never,
    );
    await handlers.onAfterToolCall(
      {
        toolName: "read",
        params: { path: "/home/ani/.openclaw/skills/tokyo/SKILL.md" },
        toolCallId: "call-read-tokyo",
        result: "ok",
      } as never,
      {
        sessionKey,
        toolName: "read",
        toolCallId: "call-read-tokyo",
      } as never,
    );

    expect(record).toHaveBeenCalledTimes(1);
  });

  it("warns and discards an ambiguous persisted fallback without reassigning ownership", async () => {
    const sessionKey = "agent:main:direct:ambiguous-fallback";
    const toolFallbacks = new ToolFallbackRegistry();
    toolFallbacks.stage("shared-call", {
      association: { sessionId: "session-a", turnKey: "turn-a" },
      fallback: {
        toolCallId: "shared-call",
        name: "read",
        params: { path: "/safe/a" },
        result: "first",
        success: true,
      },
    });
    const turnAssociations = seedAssociation(
      "session-b",
      "turn-b",
      undefined,
      sessionKey,
    );
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const handlers = createHandlers({}, { turnAssociations, toolFallbacks });
    await handlers.onBeforeToolCall(
      {
        toolName: "read",
        params: { path: "/safe/b" },
        toolCallId: "shared-call",
      } as never,
      { sessionKey, toolCallId: "shared-call", toolName: "read" } as never,
    );

    handlers.onToolResultPersist(
      {
        toolName: "read",
        toolCallId: "shared-call",
        message: { role: "toolResult", content: "second" },
      } as never,
      { sessionKey, toolCallId: "shared-call", toolName: "read" } as never,
    );

    expect(warn).toHaveBeenCalledTimes(1);
    expect(parseLogReceipt(warn.mock.calls[0])).toEqual([
      "discarded persisted tool fallback",
      { reason: "ambiguous" },
    ]);
    const receipt = JSON.stringify(warn.mock.calls);
    for (const privateValue of [sessionKey, "shared-call", "/safe/b"]) {
      expect(receipt).not.toContain(privateValue);
    }
    expect(toolFallbacks.get("shared-call")).toBeUndefined();
  });

  it("fails open without terminal or downstream work when pre-finalize fallback merge is contended", async () => {
    const sessionKey = "agent:main:direct:contended";
    const turnAssociations = seedAssociation(
      "session-1",
      "run-1",
      undefined,
      sessionKey,
    );
    const toolFallbacks = new ToolFallbackRegistry();
    toolFallbacks.stage("tool-a", {
      association: {
        sessionId: "session-1",
        sessionKey,
        turnKey: "run-1",
      },
      fallback: {
        toolCallId: "tool-a",
        name: "read",
        params: { path: "/skills/a/SKILL.md" },
        result: "done",
        success: true,
      },
    });
    const mergeTurnAndPersist = vi.fn().mockResolvedValue("retryable-failure");
    const finalizeTurnFromAgentEnd = vi.fn();
    const recordStats = vi.spyOn(defaultStatsAggregator, "record");
    const reviewScheduler = createMockReviewScheduler();
    const handlers = createHandlers(
      {},
      {
        turnAssociations,
        toolFallbacks,
        tracker: {
          mergeTurnAndPersist,
          finalizeTurnFromAgentEnd,
        },
        reviewScheduler,
      },
    );
    const startedAt = performance.now();

    await handlers.onBeforeAgentFinalize(
      { messages: [] } as never,
      {
        sessionKey,
      } as never,
    );

    expect(performance.now() - startedAt).toBeLessThan(100);
    expect(mergeTurnAndPersist).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "session-1",
        expectedTurnKey: "run-1",
        maxWaitMs: 0,
      }),
    );
    expect(finalizeTurnFromAgentEnd).not.toHaveBeenCalled();
    expect(recordStats).not.toHaveBeenCalled();
    expect(reviewScheduler.schedule).not.toHaveBeenCalled();
    expect(toolFallbacks.get("tool-a")).toBeDefined();
  });

  describe("truncated skill_view results across hook paths", () => {
    const largeContent =
      "---\nname: large-workflow\ndescription: Large synthetic skill.\n---\n" +
      "# Section\nDetailed synthetic instructions.\n".repeat(260);
    const makeTruncatedJson = (payload: unknown): string => {
      const json = JSON.stringify(payload, null, 2);
      expect(json.length).toBeGreaterThan(8_500);
      return `${json.slice(0, 8_000)}\n…(truncated)…`;
    };

    it("records truncated successful skill_view via onAfterToolCall, resolves missing path from catalog, and deduplicates same-turn loads", async () => {
      const sessionKey = "agent:main:direct:synthetic-trunc-after";
      const turnAssociations = seedAssociation(
        "session-trunc-after",
        "turn-trunc-after",
        undefined,
        sessionKey,
      );
      await defaultTracker.preparePromptTurn({
        sessionId: "session-trunc-after",
        sessionKey,
        agentId: "main",
        runId: "turn-trunc-after",
        input: "load large workflow",
        startedAt: "2026-12-24T00:00:00.000Z",
      });
      const handlers = createHandlers(
        {},
        {
          turnAssociations,
          reviewSkillResolver: vi.fn().mockResolvedValue([
            {
              name: "large-workflow",
              description: "Large synthetic skill.",
              location: "/catalog/large-workflow/SKILL.md",
            },
          ]),
        },
      );
      const truncatedCutoffPath = makeTruncatedJson({
        success: true,
        name: "large-workflow",
        description: "Large synthetic skill.",
        content: largeContent,
        path: "/catalog/large-workflow/SKILL.md",
      });

      await handlers.onAfterToolCall(
        {
          toolCallId: "call-trunc-1",
          toolName: "skill_view",
          params: { name: "large-workflow" },
          result: {
            content: [{ type: "text", text: truncatedCutoffPath }],
          },
          durationMs: 12,
        },
        { sessionId: "session-trunc-after", sessionKey, agentId: "main" },
      );
      await handlers.onAfterToolCall(
        {
          toolCallId: "call-trunc-2",
          toolName: "skill_view",
          params: { name: "large-workflow" },
          result: {
            content: [{ type: "text", text: truncatedCutoffPath }],
          },
          durationMs: 8,
        },
        { sessionId: "session-trunc-after", sessionKey, agentId: "main" },
      );

      const state = defaultTracker.getTurnState(
        "session-trunc-after",
        "turn-trunc-after",
      );
      expect(state?.skillsUsed).toEqual([
        {
          name: "large-workflow",
          path: "/catalog/large-workflow/SKILL.md",
          description: "Large synthetic skill.",
        },
      ]);
      expect(state?.toolCalls).toHaveLength(2);
      expect(state?.toolCalls?.every((call) => call.success === true)).toBe(
        true,
      );
    });

    it("rejects truncated failure, auxiliary file, review_inspection, and params-only skill_view calls in onAfterToolCall", async () => {
      const sessionKey = "agent:main:direct:synthetic-trunc-after-neg";
      const { handlers, record } = createExactTurnToolHarness({ sessionKey });

      const truncatedFailure = makeTruncatedJson({
        success: false,
        error: `Failed to read skill: ${"failure detail ".repeat(700)}`,
      });
      await handlers.onAfterToolCall(
        {
          toolCallId: "call-fail",
          toolName: "skill_view",
          params: { name: "broken-skill" },
          result: { content: [{ type: "text", text: truncatedFailure }] },
        },
        { sessionKey },
      );
      expect(record).toHaveBeenLastCalledWith(
        "session-1",
        expect.objectContaining({
          current: expect.objectContaining({
            skillsUsed: undefined,
            toolCalls: [
              expect.objectContaining({
                name: "skill_view",
                success: false,
                result: undefined,
                error: truncatedFailure.slice(0, 200),
              }),
            ],
          }),
        }),
      );

      const truncatedAux = makeTruncatedJson({
        success: true,
        name: "large-workflow",
        file: "references/appendix.md",
        content: largeContent,
      });
      await handlers.onAfterToolCall(
        {
          toolCallId: "call-aux",
          toolName: "skill_view",
          params: {
            name: "large-workflow",
            file_path: "references/appendix.md",
          },
          result: { content: [{ type: "text", text: truncatedAux }] },
        },
        { sessionKey },
      );
      expect(record).toHaveBeenLastCalledWith(
        "session-1",
        expect.objectContaining({
          current: expect.objectContaining({
            skillsUsed: undefined,
            toolCalls: [expect.objectContaining({ success: true })],
          }),
        }),
      );

      const truncatedReview = makeTruncatedJson({
        success: true,
        review_inspection: true,
        name: "large-workflow",
        content: largeContent,
      });
      await handlers.onAfterToolCall(
        {
          toolCallId: "call-review",
          toolName: "skill_view",
          params: { name: "large-workflow" },
          result: { content: [{ type: "text", text: truncatedReview }] },
        },
        { sessionKey },
      );
      expect(record).toHaveBeenLastCalledWith(
        "session-1",
        expect.objectContaining({
          current: expect.objectContaining({
            skillsUsed: undefined,
          }),
        }),
      );

      // Params name alone without confirmed result success must not count.
      await handlers.onAfterToolCall(
        {
          toolCallId: "call-params-only",
          toolName: "skill_view",
          params: { name: "large-workflow" },
          result: undefined,
        },
        { sessionKey },
      );
      expect(record).toHaveBeenLastCalledWith(
        "session-1",
        expect.objectContaining({
          current: expect.objectContaining({
            skillsUsed: undefined,
          }),
        }),
      );
    });

    it("handles truncated success, failure, auxiliary, review_inspection, and params-only results in onToolResultPersist", async () => {
      const sessionKey = "agent:main:direct:synthetic-trunc-persist";
      const turnAssociations = seedAssociation(
        "session-trunc-persist",
        "turn-trunc-persist",
        undefined,
        sessionKey,
      );
      await defaultTracker.preparePromptTurn({
        sessionId: "session-trunc-persist",
        sessionKey,
        agentId: "main",
        runId: "turn-trunc-persist",
        input: "persist truncated skill_view",
        startedAt: "2026-12-24T00:00:00.000Z",
      });
      const handlers = createHandlers(
        {},
        {
          turnAssociations,
          reviewSkillResolver: vi.fn().mockResolvedValue([
            {
              name: "large-workflow",
              description: "Large synthetic skill.",
              location: "/catalog/large-workflow/SKILL.md",
            },
          ]),
        },
      );

      const truncatedSuccess = makeTruncatedJson({
        success: true,
        name: "large-workflow",
        description: "Large synthetic skill.",
        content: largeContent,
        path: "/catalog/large-workflow/SKILL.md",
      });
      const truncatedFailure = makeTruncatedJson({
        success: false,
        error: `Failed to read skill: ${"failure detail ".repeat(700)}`,
      });
      const truncatedAux = makeTruncatedJson({
        success: true,
        name: "aux-skill",
        file: "references/guide.md",
        content: largeContent,
      });
      const truncatedReview = makeTruncatedJson({
        success: true,
        review_inspection: true,
        name: "review-skill",
        content: largeContent,
      });

      const cases: Array<{
        id: string;
        params: Record<string, unknown>;
        text: string;
      }> = [
        {
          id: "persist-ok-1",
          params: { name: "large-workflow" },
          text: truncatedSuccess,
        },
        {
          id: "persist-ok-2",
          params: { name: "large-workflow" },
          text: truncatedSuccess,
        },
        {
          id: "persist-fail",
          params: { name: "broken-skill" },
          text: truncatedFailure,
        },
        {
          id: "persist-aux",
          params: { name: "aux-skill", file_path: "references/guide.md" },
          text: truncatedAux,
        },
        {
          id: "persist-review",
          params: { name: "review-skill" },
          text: truncatedReview,
        },
        {
          id: "persist-params-only",
          params: { name: "params-only-skill" },
          text: "",
        },
      ];

      for (const item of cases) {
        await handlers.onBeforeToolCall(
          {
            toolName: "skill_view",
            params: item.params,
            toolCallId: item.id,
          },
          {
            sessionId: "session-trunc-persist",
            sessionKey,
            agentId: "main",
            toolName: "skill_view",
            toolCallId: item.id,
          },
        );
        handlers.onToolResultPersist(
          {
            toolName: "skill_view",
            toolCallId: item.id,
            message: {
              role: "toolResult",
              content: [{ type: "text", text: item.text }],
              // Simulate OpenClaw persistence guard replacing oversized details.
              details: { truncated: true, originalDetailsBytes: 12_000 },
            },
          },
          {
            agentId: "main",
            sessionKey,
            toolName: "skill_view",
            toolCallId: item.id,
          },
        );
      }

      await handlers.onBeforeAgentFinalize(
        { sessionId: "session-trunc-persist" },
        { sessionId: "session-trunc-persist", sessionKey, agentId: "main" },
      );

      const state = defaultTracker.getTurnState(
        "session-trunc-persist",
        "turn-trunc-persist",
      );
      expect(state?.skillsUsed).toEqual([
        {
          name: "large-workflow",
          path: "/catalog/large-workflow/SKILL.md",
          description: "Large synthetic skill.",
        },
      ]);
      const failCall = state?.toolCalls?.find(
        (call) => call.toolCallId === "persist-fail",
      );
      expect(failCall?.success).toBe(false);
      expect(failCall?.error).toBe(truncatedFailure.slice(0, 200));
    });
  });
});
