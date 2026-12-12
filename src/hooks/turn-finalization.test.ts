import {
  defaultTracker,
  defaultStatsAggregator,
  createHookHandlers,
  defaultCatalog,
  createHandlers,
  completeAgentTurn,
  createMockReviewScheduler,
  bindAssociation,
  seedAssociation,
  createFinalizedTurnHarness,
} from "./handlers.test-helper.js";
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OpenClawPluginApi } from "../api.js";
import { logger, setApiLogger, resetApiLogger } from "../api.js";
import { resolveConfig } from "../config.js";
import { SessionTracker } from "../session/index.js";
import { StatsAggregator } from "../stats/index.js";
import { resolvePackageRoot } from "../file-utils.js";

import { emitAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";
import { TurnAssociationRegistry } from "./turn-associations.js";
import { ToolFallbackRegistry } from "./tool-fallback-registry.js";
import type { IntentReviewLogWriter } from "../review/log-writer.js";

vi.mock("openclaw/plugin-sdk/agent-harness-runtime", () => ({
  emitAgentEvent: vi.fn(),
}));

describe("settled turn finalization", () => {
  it.each([
    { role: "toolResult", content: "tool output" },
    { role: "assistant", content: [{ type: "toolCall", name: "exec" }] },
  ])(
    "keeps an anonymous turn through a tool loop, then attributes a genuine repeat",
    async (toolStep) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "anonymous-replay-"));
      const tracker = SessionTracker.create(root);
      const turnAssociations = new TurnAssociationRegistry();
      const handlers = createHandlers(
        {
          config: {},
          runtime: {
            state: { resolveStateDir: () => root },
            agent: { resolveAgentWorkspaceDir: () => root },
          },
        },
        {
          config: () =>
            resolveConfig({ routing: { skills: { search: { limit: 0 } } } }),
          tracker,
          statsAggregator: StatsAggregator.create(root),
          turnAssociations,
        },
      );
      const ctx = {
        agentId: "main",
        sessionId: "anon",
        sessionKey: "agent:main:main",
        messageProvider: "webchat",
        trigger: "user",
      };
      const user = { role: "user", content: "repeat" };
      const prompt = (messages: unknown[]) =>
        handlers.onBeforePromptBuild({ prompt: user.content, messages }, ctx);
      try {
        await prompt([user]);
        const first = tracker.getCurrentState(ctx.sessionId)!;
        await prompt([
          user,
          { role: "assistant", content: "Checking." },
          toolStep,
          { role: "system", content: "metadata" },
        ]);
        expect(tracker.getCurrentState(ctx.sessionId)).toEqual(first);
        expect(
          turnAssociations.resolveAnonymousSession(ctx.sessionId)?.turnKey,
        ).toBe(first.turnKey);
        await prompt([user, { role: "assistant", content: "Done." }, user]);
        const second = tracker.getCurrentState(ctx.sessionId)!;
        expect(second.turnKey).not.toBe(first.turnKey);
        expect(
          turnAssociations.resolveAnonymousSession(ctx.sessionId),
        ).toBeUndefined();
        expect(turnAssociations.resolveSession(ctx.sessionKey)?.turnKey).toBe(
          second.turnKey,
        );
        await completeAgentTurn(handlers, { messages: [], success: true }, ctx);
        expect(
          tracker.getCurrentState(ctx.sessionId)?.timestamps?.end,
        ).toBeUndefined();
        // An explicit host run binding can still complete the successor.
        bindAssociation(turnAssociations, {
          sessionId: ctx.sessionId,
          sessionKey: ctx.sessionKey,
          turnKey: second.turnKey!,
          runId: "second-run",
        });
        await completeAgentTurn(
          handlers,
          { messages: [], success: true },
          { ...ctx, runId: "second-run" },
        );
        expect(
          tracker.getCurrentState(ctx.sessionId)?.timestamps?.end,
        ).toBeTruthy();
        expect(
          tracker.getTurnState(ctx.sessionId, first.turnKey!)?.timestamps?.end,
        ).toBeUndefined();
      } finally {
        await handlers.disposePromptWork();
        await handlers.reviewScheduler.dispose();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("reuses a native admission across provider fallback and records Review cadence once", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "settled-fallback-"));
    const tracker = SessionTracker.create(root);
    const statsAggregator = StatsAggregator.create(root);
    const record = vi.spyOn(statsAggregator, "record");
    const toolFallbacks = new ToolFallbackRegistry();
    const scheduler = createMockReviewScheduler();
    const getReviewModelRef = vi.fn(() => ({
      provider: "fixture",
      model: "review",
    }));
    const handlers = createHandlers(
      {
        config: {},
        runtime: { agent: { resolveAgentWorkspaceDir: () => root } },
      },
      {
        config: () =>
          resolveConfig({
            review: {
              enabled: true,
              triggers: { relationHealthCheck: { everyTurns: 1 } },
            },
          }),
        tracker,
        statsAggregator,
        toolFallbacks,
        reviewScheduler: scheduler,
        loadReviewSubagent: async () => ({
          getReviewModelRef,
          runReviewSubagent: vi.fn(),
        }),
      },
    );
    const ctx = {
      sessionId: "fallback-session",
      sessionKey: "agent:main:main",
      agentId: "main",
      messageProvider: "webchat",
      trigger: "user",
      runId: "fallback-run",
    };
    const prompt = {
      prompt: "Run the manual workflow",
      messages: [],
      currentUserMessageId: "admission",
    };
    const state = () => tracker.getCurrentState(ctx.sessionId);
    try {
      await handlers.onBeforePromptBuild(prompt, ctx);
      const turnKey = state()?.turnKey;
      expect(turnKey).toBeTruthy();
      expect(state()?.matchedSkills).toBeUndefined();
      toolFallbacks.stage("primary-tool", {
        association: { sessionId: ctx.sessionId, turnKey: turnKey! },
        fallback: {
          toolCallId: "primary-tool",
          name: "exec",
          params: {},
          result: "done",
          success: true,
        },
      });
      await handlers.onAgentEnd(
        { success: false, error: "primary failed", messages: [] },
        ctx,
      );
      expect(state()?.timestamps?.end).toBeUndefined();
      expect(state()?.skillTurnNumber).toBeUndefined();
      expect(state()?.toolCalls).toMatchObject([
        { toolCallId: "primary-tool" },
      ]);
      expect(toolFallbacks.get("primary-tool")).toBeUndefined();
      expect(record).not.toHaveBeenCalled();
      expect(scheduler.schedule).not.toHaveBeenCalled();
      const fallbackCtx = { ...ctx, runId: "fallback-alias" };
      await handlers.onBeforePromptBuild(prompt, fallbackCtx);
      expect(state()?.turnKey).toBe(turnKey);
      await handlers.onAfterToolCall(
        {
          toolName: "skill_view",
          params: { name: "manual" },
          result: JSON.stringify({
            success: true,
            name: "manual",
            content: "Instructions",
            path: "/skills/manual/SKILL.md",
          }),
        },
        fallbackCtx,
      );
      const assertActive = vi.fn(() => {
        throw new Error("attempt invocation expired");
      });
      await handlers.onAgentEnd(
        {
          success: true,
          messages: [{ role: "assistant", content: "fallback answer" }],
        },
        {
          ...fallbackCtx,
          hookInvocation: { assertActive } as never,
          modelProviderId: "fallback-provider",
          modelId: "fallback-model",
        },
      );
      expect(state()?.timestamps?.end).toBeUndefined();
      expect(state()?.skillTurnNumber).toBeUndefined();
      expect(record).not.toHaveBeenCalled();
      expect(scheduler.schedule).not.toHaveBeenCalled();
      const settled = {
        ...fallbackCtx,
        stream: "lifecycle" as const,
        seq: 1,
        ts: Date.now(),
        data: { phase: "end", executionSettled: true },
      };
      await handlers.onAgentLifecycleEvent(settled);
      await handlers.onAgentLifecycleEvent(settled);
      expect(state()).toMatchObject({
        turnKey,
        result: "fallback answer",
        skillsUsed: [{ name: "manual" }],
        timestamps: { end: expect.any(String) },
      });
      expect(state()?.error).toBeUndefined();
      expect(
        tracker.getReviewSnapshotForTurn(ctx.sessionId, turnKey!)?.turnNumber,
      ).toBe(1);
      expect(record).toHaveBeenCalledOnce();
      expect(statsAggregator.listProcessedEventIds().size).toBe(1);
      expect(scheduler.schedule).toHaveBeenCalledOnce();
      expect(getReviewModelRef).toHaveBeenCalledWith(
        expect.anything(),
        "main",
        expect.anything(),
        {
          modelProviderId: "fallback-provider",
          modelId: "fallback-model",
        },
      );
      expect(assertActive).not.toHaveBeenCalled();
    } finally {
      await handlers.disposePromptWork();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    {
      label: "failed attempt",
      attempt: true,
      data: { phase: "error" },
      error: "attempt error",
      result: "attempt reply",
    },
    {
      label: "lifecycle error overrides the attempt",
      attempt: true,
      data: { phase: "error", error: "provider error" },
      error: "provider error",
      result: "attempt reply",
    },
    {
      label: "preflight failure",
      data: { phase: "error", error: "preflight error" },
      error: "preflight error",
    },
    {
      label: "restart abort",
      data: { phase: "end", aborted: true, stopReason: "restart" },
      error: "restart",
    },
    {
      label: "provider timeout",
      data: { phase: "end", timeoutPhase: "provider" },
      error: "hard_timeout",
    },
    {
      label: "terminal reply after failed attempt",
      attempt: true,
      data: {
        phase: "end",
        terminalReply: { disposition: "visible", text: "  terminal answer  " },
      },
      result: "terminal answer",
    },
    {
      label: "terminal reply after an empty successful attempt",
      attempt: "empty",
      data: {
        phase: "end",
        terminalReply: { disposition: "visible", text: "terminal answer" },
      },
      result: "terminal answer",
    },
    {
      label: "terminal reply without an attempt",
      data: {
        phase: "end",
        terminalReply: { disposition: "visible", text: "terminal answer" },
      },
      result: "terminal answer",
    },
  ])(
    "settles $label after ignoring intermediate lifecycle events",
    async ({ attempt, data, error, result }) => {
      const { handlers, finalizeTurn } = createFinalizedTurnHarness({});
      const ctx = { sessionId: "session-1", runId: "settled-run" };
      const lifecycle = {
        ...ctx,
        stream: "lifecycle" as const,
        seq: 1,
        ts: 1234,
      };
      if (attempt) {
        await handlers.onAgentEnd(
          {
            success: attempt === "empty",
            error: attempt === "empty" ? undefined : "attempt error",
            messages:
              attempt === "empty"
                ? []
                : [{ role: "assistant", content: "attempt reply" }],
          },
          ctx,
        );
      }
      for (const intermediate of [
        {
          ...lifecycle,
          stream: "assistant" as const,
          data: { phase: "end", executionSettled: true },
        },
        { ...lifecycle, data: { phase: "end" } },
        { ...lifecycle, data: { phase: "start", executionSettled: true } },
        {
          ...lifecycle,
          data: {
            phase: "end",
            executionSettled: true,
            yielded: true,
            livenessState: "paused",
            stopReason: "end_turn",
          },
        },
        {
          ...lifecycle,
          runId: " ",
          data: { phase: "end", executionSettled: true },
        },
      ]) {
        await handlers.onAgentLifecycleEvent(intermediate);
      }
      expect(finalizeTurn).not.toHaveBeenCalled();

      await handlers.onAgentLifecycleEvent({
        ...lifecycle,
        data: {
          ...data,
          executionSettled: true,
          endedAt: attempt ? 2345 : Number.NaN,
        },
      });
      expect(finalizeTurn).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          sessionId: ctx.sessionId,
          expectedTurnKey: "run-1",
          error,
          result,
          endedAt: new Date(attempt ? 2345 : 1234).toISOString(),
        }),
      );
    },
  );

  it("does not reconstruct a missing terminal association from mutable session state", async () => {
    const sessionKey = "agent:main:discord:direct:529296776637972480";
    const api = {
      runtime: {
        agent: {
          session: {
            listSessionEntries: vi.fn().mockReturnValue([
              {
                sessionKey,
                entry: { sessionId: "stale-event-session" },
              },
            ]),
          },
        },
      },
    };
    const resolveCurrentSessionId = vi.spyOn(
      defaultTracker,
      "resolveCurrentSessionId",
    );
    const mergeTurn = vi.spyOn(defaultTracker, "mergeTurnAndPersist");

    await createHandlers(api).onAfterToolCall(
      {
        toolName: "read",
        params: { path: "/skills/nuwa-skill/SKILL.md" },
        result: "ok",
        durationMs: 1,
      } as never,
      { sessionId: "stale-event-session", agentId: "main" },
    );

    expect(api.runtime.agent.session.listSessionEntries).not.toHaveBeenCalled();
    expect(resolveCurrentSessionId).not.toHaveBeenCalled();
    expect(mergeTurn).not.toHaveBeenCalled();
  });

  it("aggregates the completed current turn on agent_end", async () => {
    const state = {
      input: "commit this",
      intent: {
        result: {
          intent: "version-control",
          reason: "test",
          confidence: 0.9,
        },
      },
      timestamps: { start: "2026-06-11T00:00:00.000Z" },
    };
    const definition = {
      id: "version-control",
      definition: {
        triggers: ["commit"],
        examples: [],
        skills: ["git-master"],
        keywords: [],
        guidance: "Follow the version-control workflow.",
      },
    };
    vi.spyOn(defaultCatalog, "get").mockReturnValue([definition]);
    const recordStats = vi
      .spyOn(defaultStatsAggregator, "record")
      .mockReturnValue(true);
    const { handlers, finalizeTurn, getTurnState } =
      createFinalizedTurnHarness(state);

    await completeAgentTurn(
      handlers,
      { messages: [{ role: "assistant", content: "done" }] } as never,
      { sessionId: "session-1" },
    );

    expect(finalizeTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "session-1",
        expectedTurnKey: "run-1",
        result: "done",
      }),
    );
    expect(getTurnState).toHaveBeenCalledWith("session-1", "run-1");
    expect(recordStats).toHaveBeenCalledWith("session-1", state);
  });

  it.each(["finalize", "stats"] as const)(
    "observes a slow lifecycle %s without cancelling finalization",
    async (phase) => {
      vi.useFakeTimers();
      const warn = vi.fn();
      const info = vi.fn();
      setApiLogger({
        warn: (message) => warn(message),
        info: (message) => info(message),
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const state = { timestamps: { start: new Date().toISOString() } };
      vi.spyOn(defaultStatsAggregator, "record").mockResolvedValue(true);
      vi.spyOn(defaultTracker, "getAgentId").mockReturnValue("main");
      vi.mocked(defaultStatsAggregator.record).mockImplementation(() =>
        phase === "stats" ? gate.then(() => true) : Promise.resolve(true),
      );
      const { handlers, finalizeTurn } = createFinalizedTurnHarness(state);
      if (phase === "finalize")
        finalizeTurn.mockImplementation(() =>
          gate.then(() => "applied" as const),
        );
      try {
        const running = completeAgentTurn(handlers, { messages: [] } as never, {
          sessionId: "session-1",
        });
        await vi.advanceTimersByTimeAsync(24_999);
        expect(warn).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(warn).toHaveBeenCalledTimes(1);
        const message = warn.mock.calls[0]![0] as string;
        expect(JSON.parse(message.slice(message.indexOf("{")))).toMatchObject({
          hook: "agent_lifecycle",
          phase,
          elapsedMs: 25_000,
        });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(warn).toHaveBeenCalledTimes(1);
        release();
        await running;
        expect(finalizeTurn).toHaveBeenCalledTimes(1);
        expect(info).toHaveBeenCalledWith(
          expect.stringContaining('"outcome":"completed"'),
        );
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        release();
        resetApiLogger();
        vi.useRealTimers();
      }
    },
  );

  it("clears the slow warning after normal and already-finalized lifecycle", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(logger, "warn");
    const { handlers, finalizeTurn } = createFinalizedTurnHarness({});
    vi.spyOn(defaultStatsAggregator, "record").mockResolvedValue(false);
    try {
      await completeAgentTurn(handlers, { messages: [] } as never, {
        sessionId: "session-1",
      });
      finalizeTurn.mockResolvedValue("already-finalized");
      await completeAgentTurn(handlers, { messages: [] } as never, {
        sessionId: "session-1",
      });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(warn).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("records only classified lifecycle errors and preserves rejection", async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    setApiLogger({ warn: (message) => warn(message) });
    const { handlers, finalizeTurn } = createFinalizedTurnHarness({});
    const error = Object.assign(
      new Error("private-query token=private-secret"),
      { code: "private-code" },
    );
    finalizeTurn.mockRejectedValue(error);
    try {
      await expect(
        completeAgentTurn(handlers, { messages: [] } as never, {
          sessionId: "session-1",
        }),
      ).rejects.toBe(error);
      expect(warn).toHaveBeenCalledTimes(1);
      const message = warn.mock.calls[0]![0] as string;
      expect(JSON.parse(message.slice(message.indexOf("{")))).toMatchObject({
        hook: "agent_lifecycle",
        phase: "finalize",
        reason: "operation-failed",
      });
      expect(message).not.toMatch(
        /private-query|private-secret|private-code|session-1/,
      );
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      resetApiLogger();
      vi.useRealTimers();
    }
  });

  it("passes every staged fallback for the exact turn through one settled finalization", async () => {
    const state = {
      input: "read two skills",
      timestamps: { start: "2026-06-11T00:00:00.000Z" },
    };
    const toolFallbacks = new ToolFallbackRegistry();
    for (const [toolCallId, name] of [
      ["tool-a", "read"],
      ["tool-b", "skill_view"],
    ] as const) {
      toolFallbacks.stage(toolCallId, {
        association: { sessionId: "session-1", turnKey: "run-1" },
        fallback: {
          toolCallId,
          name,
          params: {},
          result: `${toolCallId}-result`,
          success: true,
        },
      });
    }
    const { handlers, finalizeTurn } = createFinalizedTurnHarness(state, {
      deps: { toolFallbacks },
    });

    const merge = vi
      .spyOn(defaultTracker, "mergeTurnAndPersist")
      .mockResolvedValue("retryable-failure");
    await completeAgentTurn(handlers, { messages: [] } as never, {
      sessionId: "session-1",
    });

    expect(merge).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        data: expect.objectContaining({
          toolCalls: [
            expect.objectContaining({ toolCallId: "tool-a" }),
            expect.objectContaining({ toolCallId: "tool-b" }),
          ],
        }),
      }),
    );
    expect(finalizeTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "session-1",
        expectedTurnKey: "run-1",
        stagedToolFallbacks: [
          expect.objectContaining({ toolCallId: "tool-a" }),
          expect.objectContaining({ toolCallId: "tool-b" }),
        ],
      }),
    );
    expect(toolFallbacks.get("tool-a")).toBeUndefined();
    expect(toolFallbacks.get("tool-b")).toBeUndefined();
  });

  it("does not repeat downstream effects for a duplicate terminal hook", async () => {
    const state = {
      input: "commit this",
      intent: {
        result: {
          intent: "version-control",
          reason: "test",
          confidence: 0.9,
        },
      },
      timestamps: { start: "2026-06-11T00:00:00.000Z" },
    };
    const definition = {
      id: "version-control",
      definition: {
        triggers: ["commit"],
        examples: [],
        skills: ["git-master"],
        keywords: [],
        guidance: "Follow the version-control workflow.",
      },
    };
    vi.spyOn(defaultCatalog, "get").mockReturnValue([definition]);
    const recordStats = vi
      .spyOn(defaultStatsAggregator, "record")
      .mockReturnValue(true);
    const { handlers, finalizeTurn } = createFinalizedTurnHarness(state);
    finalizeTurn
      .mockResolvedValueOnce("applied")
      .mockResolvedValueOnce("already-finalized");

    await completeAgentTurn(handlers, { messages: [] } as never, {
      sessionId: "session-1",
    });
    await completeAgentTurn(handlers, { messages: [] } as never, {
      sessionId: "session-1",
    });

    expect(recordStats).toHaveBeenCalledTimes(1);
  });

  it("clears a duplicate terminal fallback only when its tool call is durable", async () => {
    const state = {
      input: "read skill",
      intent: {
        result: {
          intent: "skill-lifecycle",
          reason: "test",
          confidence: 0.9,
        },
      },
      toolCalls: [{ toolCallId: "tool-a", name: "read", success: true }],
      timestamps: { start: "2026-06-11T00:00:00.000Z" },
    };
    const toolFallbacks = new ToolFallbackRegistry();
    toolFallbacks.stage("tool-a", {
      association: { sessionId: "session-1", turnKey: "run-1" },
      fallback: {
        toolCallId: "tool-a",
        name: "read",
        params: { path: "/skills/a/SKILL.md" },
        result: "done",
        success: true,
      },
    });
    const recordStats = vi.spyOn(defaultStatsAggregator, "record");
    const { handlers, finalizeTurn } = createFinalizedTurnHarness(state, {
      deps: { toolFallbacks },
    });
    vi.spyOn(defaultTracker, "mergeTurnAndPersist").mockResolvedValue("stale");
    finalizeTurn.mockResolvedValue("already-finalized");

    await completeAgentTurn(handlers, { messages: [] } as never, {
      sessionId: "session-1",
    });

    expect(toolFallbacks.get("tool-a")).toBeUndefined();
    expect(recordStats).not.toHaveBeenCalled();
  });

  it("does not own terminal state or stats before agent finalize", async () => {
    const state = {
      input: "read vue skill",
      intent: {
        result: {
          intent: "skill-lifecycle",
          reason: "test",
          confidence: 0.9,
        },
      },
      timestamps: { start: "2026-07-07T10:22:10.674Z" },
    };
    const definition = {
      id: "skill-lifecycle",
      definition: {
        triggers: ["skill"],
        examples: [],
        skills: ["vue"],
        keywords: [],
        guidance: "Follow the skill workflow.",
      },
    };
    vi.spyOn(defaultTracker, "hasIntentData").mockReturnValue(true);
    const mergeTurn = vi.spyOn(defaultTracker, "mergeTurnAndPersist");
    vi.spyOn(defaultTracker, "getCurrentState").mockReturnValue(state);
    vi.spyOn(defaultCatalog, "get").mockReturnValue([definition]);
    const recordStats = vi
      .spyOn(defaultStatsAggregator, "record")
      .mockReturnValue(true);

    await createHandlers().onBeforeAgentFinalize(
      {
        sessionId: "event-context-session",
        sessionKey: "agent:main:discord:direct:529296776637972480",
        lastAssistantMessage: "done",
        messages: [],
      } as never,
      {} as never,
    );

    expect(recordStats).not.toHaveBeenCalled();
    expect(mergeTurn).not.toHaveBeenCalled();
  });

  it("aggregates settled lifecycle using the prepared turn bound to sessionKey", async () => {
    const state = {
      input: "read skill-harness",
      intent: {
        result: {
          intent: "skill-lifecycle",
          reason: "test",
          confidence: 0.9,
        },
      },
      timestamps: { start: "2026-07-06T15:47:27.004Z" },
    };
    const definition = {
      id: "skill-lifecycle",
      definition: {
        triggers: ["skill"],
        examples: [],
        skills: ["skill-harness"],
        keywords: [],
        guidance: "Follow the skill workflow.",
      },
    };
    vi.spyOn(defaultCatalog, "get").mockReturnValue([definition]);
    const recordStats = vi
      .spyOn(defaultStatsAggregator, "record")
      .mockReturnValue(true);
    const sessionKey = "agent:main:discord:channel:1490722656197152878";
    const { handlers } = createFinalizedTurnHarness(state, {
      sessionId: "tracked-session",
      sessionKey,
    });

    await completeAgentTurn(
      handlers,
      { messages: [{ role: "assistant", content: "done" }] } as never,
      { sessionKey } as never,
    );

    expect(recordStats).toHaveBeenCalledWith("tracked-session", state);
  });

  it("does not reconstruct a missing terminal association from mutable session state", async () => {
    const sessionKey = "agent:main:discord:direct:529296776637972480";
    const api = {
      runtime: {
        agent: {
          session: {
            listSessionEntries: vi.fn().mockReturnValue([
              {
                sessionKey,
                entry: { sessionId: "stale-event-session" },
              },
            ]),
          },
        },
      },
    };
    const state = {
      input: "read nuwa skill",
      intent: {
        result: {
          intent: "skill-lifecycle",
          reason: "test",
          confidence: 0.9,
        },
      },
      timestamps: { start: "2026-07-07T10:07:46.061Z" },
    };
    const definition = {
      id: "skill-lifecycle",
      definition: {
        triggers: ["skill"],
        examples: [],
        skills: ["skill-lifecycle"],
        keywords: [],
        guidance: "Follow the skill lifecycle workflow.",
      },
    };
    const resolveCurrentSessionId = vi.spyOn(
      defaultTracker,
      "resolveCurrentSessionId",
    );
    const finalizeTurn = vi.spyOn(defaultTracker, "finalizeTurnFromAgentEnd");
    vi.spyOn(defaultTracker, "getCurrentState").mockReturnValue(state);
    vi.spyOn(defaultCatalog, "get").mockReturnValue([definition]);
    const recordStats = vi
      .spyOn(defaultStatsAggregator, "record")
      .mockReturnValue(true);

    await completeAgentTurn(
      createHandlers(api),
      { messages: [{ role: "assistant", content: "done" }] } as never,
      { sessionId: "stale-event-session", agentId: "main" },
    );

    expect(api.runtime.agent.session.listSessionEntries).not.toHaveBeenCalled();
    expect(resolveCurrentSessionId).not.toHaveBeenCalled();
    expect(recordStats).not.toHaveBeenCalled();
    expect(finalizeTurn).not.toHaveBeenCalled();
  });

  it("does not aggregate lifecycle without a tracked current turn", async () => {
    vi.spyOn(defaultTracker, "hasIntentData").mockReturnValue(false);
    const recordStats = vi.spyOn(defaultStatsAggregator, "record");

    await completeAgentTurn(createHandlers(), { messages: [] } as never, {});

    expect(recordStats).not.toHaveBeenCalled();
  });

  it.each([
    "disabled",
    "no-trigger",
    "aborted",
    "disposed",
    "expired-hook",
    "missing-turn",
    "active",
  ])("loads Review only for an eligible active turn (%s)", async (scenario) => {
    const controller = new AbortController();
    let disposed = false;
    let expired = false;
    const state = {
      turnKey: "run-1",
      input: "fixture request",
      matchedSkills: ["fixture-skill"],
      confidence: 0.2,
      timestamps: {
        start: "2026-10-18T00:00:00.000Z",
        end: "2026-10-18T00:00:01.000Z",
      },
    };
    const snapshot = {
      sessionId: "session-1",
      agentId: "main",
      eventId: "fixture-turn-event",
      turnNumber: scenario === "no-trigger" ? 9 : 10,
      current: state,
      recent: [],
    };
    const getSnapshot = vi
      .spyOn(defaultTracker, "getReviewSnapshotForTurn")
      .mockReturnValue(snapshot as never);
    vi.spyOn(defaultStatsAggregator, "record").mockResolvedValue(true);
    const scheduler = {
      ...createMockReviewScheduler(),
      isDisposed: () => disposed,
    };
    const module = {
      getReviewModelRef: vi.fn(() => ({
        provider: "fixture",
        model: "fixture-review",
      })),
      runReviewSubagent: vi
        .fn()
        .mockResolvedValue({ findings: [], outcome: "nofinding" }),
    };
    let release!: (value: typeof module) => void;
    const loading = new Promise<typeof module>((resolve) => {
      release = resolve;
    });
    const loadReviewSubagent = vi.fn(() => loading);
    const { handlers } = createFinalizedTurnHarness(state, {
      api: { lifecycle: { signal: controller.signal } as never },
      deps: {
        config: () =>
          resolveConfig({
            review: {
              enabled: scenario !== "disabled",
              model: "fixture/review",
            },
          }),
        reviewScheduler: scheduler,
        loadReviewSubagent,
        reviewLogWriter: {
          inspectionOffsetsForEvent: () => () => 0,
          record: vi.fn(),
        },
      },
    });
    await handlers.onAgentEnd(
      { messages: [] } as never,
      {
        sessionId: "session-1",
        agentId: "main",
        hookInvocation: {
          assertActive: () => {
            if (expired) throw new Error("fixture invocation expired");
          },
        },
      } as never,
    );
    if (scenario === "expired-hook") expired = true;
    const finishing = handlers.onAgentLifecycleEvent({
      stream: "lifecycle",
      runId: "settled-run",
      sessionId: "session-1",
      seq: 1,
      ts: Date.now(),
      data: { phase: "end", executionSettled: true },
    });
    if (scenario === "disabled" || scenario === "no-trigger") {
      await finishing;
      expect(loadReviewSubagent).not.toHaveBeenCalled();
      expect(scheduler.schedule).not.toHaveBeenCalled();
      return;
    }
    try {
      await vi.waitFor(() => expect(loadReviewSubagent).toHaveBeenCalledOnce());
      if (scenario === "aborted") controller.abort();
      if (scenario === "disposed") disposed = true;
      if (scenario === "missing-turn") getSnapshot.mockReturnValue(undefined);
    } finally {
      release(module);
      await finishing;
    }
    if (scenario !== "active" && scenario !== "expired-hook") {
      expect(scheduler.schedule).not.toHaveBeenCalled();
      expect(module.runReviewSubagent).not.toHaveBeenCalled();
    } else {
      expect(scheduler.schedule).toHaveBeenCalledOnce();
      expect(module.runReviewSubagent).not.toHaveBeenCalled();
      await scheduler.flush();
      expect(module.runReviewSubagent).not.toHaveBeenCalled();
    }
  });

  it.each([
    { everyTurns: 1, prompt: "Run the manual workflow", limit: 0, load: true },
    { everyTurns: 2, prompt: "Run the manual workflow", limit: 0, load: true },
    { everyTurns: 1, prompt: "繼續", limit: 5, load: true },
    { everyTurns: 1, prompt: "繼續", limit: 5, load: false },
  ])(
    "tracks eligibility when dynamic routing skips ($prompt, load=$load, cadence=$everyTurns)",
    async ({ everyTurns, prompt, limit, load }) => {
      const root = fs.mkdtempSync(
        path.join(os.tmpdir(), "manual-skill-review-"),
      );
      const tracker = SessionTracker.create(root);
      const statsAggregator = StatsAggregator.create(root);
      const search = vi.fn();
      const routingSelector = vi.fn();
      const reviewScheduler = createMockReviewScheduler();
      const handlers = createHandlers(
        {
          config: {},
          runtime: {
            state: { resolveStateDir: () => root },
            agent: { resolveAgentWorkspaceDir: () => root },
          },
        },
        {
          config: () =>
            resolveConfig({
              routing: { skills: { search: { limit } } },
              review: {
                enabled: true,
                model: "fixture/review",
                triggers: { relationHealthCheck: { everyTurns } },
              },
            }),
          dataRoot: root,
          tracker,
          statsAggregator,
          qmdSkillIndex: { search },
          routingSelector,
          reviewScheduler,
        },
      );
      const ctx = {
        agentId: "main",
        sessionKey: "agent:main:main",
        sessionId: "manual-session",
        runId: "manual-run",
        trigger: "user" as const,
        messageProvider: "webchat",
      };
      try {
        await handlers.onBeforePromptBuild({ prompt, messages: [] }, ctx);
        expect(tracker.getCurrentState(ctx.sessionId)?.turnKey).toBe(ctx.runId);
        if (load)
          await handlers.onAfterToolCall(
            {
              toolName: "skill_view",
              params: { name: "manual" },
              result: JSON.stringify({
                success: true,
                name: "manual",
                content: "Manual instructions",
                path: path.join(root, "skills/manual/SKILL.md"),
              }),
            },
            ctx,
          );
        await completeAgentTurn(handlers, { messages: [], success: true }, ctx);

        expect(search).not.toHaveBeenCalled();
        expect(routingSelector).not.toHaveBeenCalled();
        const state = tracker.getCurrentState(ctx.sessionId)!;
        expect(state.skillsUsed?.map((skill) => skill.name) ?? []).toEqual(
          load ? ["manual"] : [],
        );
        expect(state.matchedSkills).toBeUndefined();
        expect(statsAggregator.listProcessedEventIds().size).toBe(load ? 1 : 0);
        if (load && everyTurns === 1) {
          expect(reviewScheduler.schedule).toHaveBeenCalledOnce();
          expect(reviewScheduler.schedule.mock.calls[0][0]).toMatchObject({
            snapshot: {
              turnNumber: 1,
              current: {
                skillsUsed: [expect.objectContaining({ name: "manual" })],
              },
            },
          });
        } else {
          expect(reviewScheduler.schedule).not.toHaveBeenCalled();
        }
      } finally {
        await handlers.disposePromptWork();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { newerOwner: false, sparse: false },
    { newerOwner: false, sparse: true },
    { newerOwner: true, sparse: false },
    { newerOwner: true, sparse: true },
    { newerOwner: false, sparse: true, provider: "discord" },
    { newerOwner: true, sparse: true, provider: "discord" },
  ])(
    "deduplicates completed native admissions and resumes pending ones after hook reload (newer owner: $newerOwner, sparse: $sparse, provider: $provider)",
    async ({ newerOwner, sparse, provider = "webchat" }) => {
      const root = fs.mkdtempSync(
        path.join(os.tmpdir(), "native-review-reload-"),
      );
      const reviewScheduler = createMockReviewScheduler();
      const config = resolveConfig({
        review: { enabled: true, model: "fixture/review" },
      });
      const ctx = {
        agentId: "main",
        sessionId: "reloaded-session",
        sessionKey:
          provider === "discord"
            ? "agent:main:discord:direct:123"
            : "agent:main:direct:123",
        trigger: "user" as const,
        messageProvider: provider,
      };
      const lookup = vi.fn().mockResolvedValue(undefined);
      function generation() {
        const tracker = SessionTracker.create(root);
        const turnAssociations = new TurnAssociationRegistry();
        const handlers = createHandlers(
          {
            config: {},
            runtime: {
              state: { resolveStateDir: () => root },
              agent: {
                resolveAgentWorkspaceDir: () => root,
                session: { getSessionEntryByIdAsync: lookup },
              },
            },
          },
          {
            config: () => config,
            dataRoot: root,
            tracker,
            statsAggregator: StatsAggregator.create(root),
            reviewScheduler,
            turnAssociations,
          },
        );
        return {
          tracker,
          turnAssociations,
          dispose: () => handlers.disposePromptWork(),
          prompt: (
            id: string,
            runId: string,
            sessionKey: string | undefined = ctx.sessionKey,
          ) =>
            handlers.onBeforePromptBuild(
              {
                currentUserMessageId: id,
                currentUserMessage: "繼續",
                prompt: "繼續",
                messages: [],
              },
              { ...ctx, runId, sessionKey },
            ),
          load: (runId: string) =>
            handlers.onAfterToolCall(
              {
                toolName: "skill_view",
                params: { name: "manual" },
                result: JSON.stringify({
                  success: true,
                  name: "manual",
                  content: "Manual instructions",
                  path: path.join(root, "skills/manual/SKILL.md"),
                }),
              },
              { ...ctx, runId },
            ),
          end: (runId: string) =>
            completeAgentTurn(
              handlers,
              { messages: [], success: true },
              { ...ctx, runId },
            ),
        };
      }
      let f = generation();
      const reload = async () => {
        await f.dispose();
        f = generation();
      };
      try {
        for (let i = 1; i <= 9; i++) {
          await f.prompt(`message-${i}`, `run-${i}`);
          await f.load(`run-${i}`);
          await f.end(`run-${i}`);
        }
        const ninth = f.tracker.getCurrentState(ctx.sessionId)!;
        expect(ninth.skillTurnNumber).toBe(9);
        expect(ninth.timestamps?.end).toBeTruthy();
        expect(reviewScheduler.schedule).not.toHaveBeenCalled();

        await reload();
        const warn = vi.spyOn(logger, "warn");
        await Promise.all([
          f.prompt("message-9", "run-9"),
          f.prompt("message-9", "run-9-rebuild"),
        ]);
        expect(
          warn.mock.calls.some(([message]) =>
            message.startsWith("before_prompt_build hook error"),
          ),
        ).toBe(false);
        for (const alias of ["run-9", "run-9-rebuild"]) {
          expect(f.turnAssociations.hasRun(alias)).toBe(true);
          expect(f.turnAssociations.resolve(alias)).toBeUndefined();
        }
        await f.load("run-9");
        await f.end("run-9");
        expect(f.tracker.getCurrentState(ctx.sessionId)).toEqual(ninth);
        expect(reviewScheduler.schedule).not.toHaveBeenCalled();

        // A distinct admission may legitimately reuse the predecessor's run alias.
        await reload();
        await f.prompt("message-10", "run-9");
        const pending = f.tracker.getCurrentState(ctx.sessionId)!;
        expect(pending.turnKey).not.toBe(ninth.turnKey);
        expect(pending.timestamps?.end).toBeUndefined();
        await reload();
        if (newerOwner) await f.prompt("message-11", "run-11");
        const currentKey = f.tracker.getCurrentState(ctx.sessionId)!.turnKey;
        await f.prompt("message-10", "run-10", sparse ? "" : ctx.sessionKey);
        expect(f.tracker.getCurrentState(ctx.sessionId)?.turnKey).toBe(
          currentKey,
        );
        await f.load("run-10");
        await f.end("run-10");
        await f.prompt("message-10", "run-10-rebuild", "");
        expect(f.turnAssociations.hasRun("run-10-rebuild")).toBe(true);
        expect(f.turnAssociations.resolve("run-10-rebuild")).toBeUndefined();
        await f.load("run-10-rebuild");
        await f.end("run-10");
        expect(
          f.tracker.getTurnState(ctx.sessionId, pending.turnKey!)
            ?.skillTurnNumber,
        ).toBe(10);
        if (newerOwner)
          expect(
            f.tracker.getCurrentState(ctx.sessionId)?.timestamps?.end,
          ).toBeUndefined();
        expect(reviewScheduler.schedule).toHaveBeenCalledOnce();
        expect(
          reviewScheduler.schedule.mock.calls[0][0].snapshot.turnNumber,
        ).toBe(10);
      } finally {
        await f.dispose();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("enqueues a due relation review without awaiting it", async () => {
    const snapshot = {
      sessionId: "session-1",
      agentId: "main",
      eventId: "session-1:2026-06-11T00:00:00.000Z",
      turnNumber: 10,
      current: {
        input: "不對，應該是別的做法",
        toolCalls: Array.from({ length: 5 }, () => ({
          name: "exec",
        })),
        timestamps: { start: "2026-06-11T00:00:00.000Z" },
      },
      recent: [],
    };
    const state = {
      input: snapshot.current.input,
      toolCalls: snapshot.current.toolCalls?.map((call) => ({
        ...call,
        params: {},
      })),
      timestamps: snapshot.current.timestamps,
    };
    vi.spyOn(defaultTracker, "finalizeTurnFromAgentEnd").mockResolvedValue(
      "applied",
    );
    vi.spyOn(defaultTracker, "getTurnState").mockReturnValue(state);
    vi.spyOn(defaultTracker, "getReviewSnapshotForTurn").mockReturnValue(
      snapshot,
    );
    vi.spyOn(defaultStatsAggregator, "record").mockResolvedValue(true);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ih-review-skills-"));
    const workspaceDir = path.join(tmp, "workspace");
    const skillDir = path.join(workspaceDir, "skills", "analysis");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: analysis\ndescription: Break down unclear tasks.\n---\n",
    );
    const reviewScheduler = createMockReviewScheduler();
    const reviewer = vi.fn().mockResolvedValue({
      findings: [],
      outcome: "nofinding" as const,
    });
    const reviewLogWriter = {
      inspectionOffsetsForEvent: () => () => 0,
      record: vi.fn(),
    };
    const turnAssociations = seedAssociation("session-1", "run-1");
    const handlers = createHookHandlers({
      api: {
        config: {},
        runtime: {
          state: { resolveStateDir: () => "/missing-state" },
          agent: {
            resolveAgentWorkspaceDir: () => workspaceDir,
          },
        },
      } as unknown as OpenClawPluginApi,
      config: () =>
        resolveConfig({
          review: {
            enabled: true,
            model: "google/test-review",
          },
        }),
      refreshLiveConfigFromRuntime: vi.fn(),
      reviewScheduler,
      reviewer,
      reviewLogWriter,
      dataRoot: tmp,
      turnAssociations,
    });

    await completeAgentTurn(handlers, { messages: [] } as never, {
      sessionId: "session-1",
      agentId: "main",
    });

    expect(reviewScheduler.schedule).toHaveBeenCalledOnce();
    expect(reviewer).not.toHaveBeenCalled();
    await reviewScheduler.flush();
    expect(reviewer).not.toHaveBeenCalled();
    expect(reviewLogWriter.record).toHaveBeenCalledWith(
      snapshot.eventId,
      expect.objectContaining({ sessionId: "session-1" }),
      [],
      {
        outcome: "skipped",
        relationSearchCount: 0,
        relationPreparation: {
          status: "skipped",
          reason: "no-seeds",
          requestedSeeds: 0,
          capturedSeeds: 0,
          capturedExtras: 0,
          existingNeighborAttempts: 0,
          discoveryAttempts: 0,
          skippedCaptureCount: 0,
        },
      },
    );
    expect(fs.existsSync(path.join(tmp, "review.json"))).toBe(false);
    fs.rmSync(tmp, { recursive: true, force: true });
  }, 30_000);

  it("persists relation review records in distinct per-handler data roots", async () => {
    const firstRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hook-review-a-"));
    const secondRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hook-review-b-"));
    const snapshot = {
      sessionId: "session-1",
      agentId: "main",
      eventId: "session-1:2026-06-11T00:00:00.000Z",
      turnNumber: 10,
      current: {
        input: "不對，應該是別的做法",
        toolCalls: Array.from({ length: 5 }, () => ({ name: "exec" })),
        timestamps: { start: "2026-06-11T00:00:00.000Z" },
      },
      recent: [],
    };
    const state = {
      input: snapshot.current.input,
      toolCalls: snapshot.current.toolCalls.map((call) => ({
        ...call,
        params: {},
      })),
      timestamps: snapshot.current.timestamps,
    };
    vi.spyOn(defaultTracker, "finalizeTurnFromAgentEnd").mockResolvedValue(
      "applied",
    );
    vi.spyOn(defaultTracker, "getTurnState").mockReturnValue(state);
    vi.spyOn(defaultTracker, "getReviewSnapshotForTurn").mockReturnValue(
      snapshot,
    );
    vi.spyOn(defaultStatsAggregator, "record").mockResolvedValue(true);
    vi.spyOn(defaultCatalog, "get").mockReturnValue([
      {
        id: "other",
        definition: {
          triggers: ["Unmatched requests"],
          examples: ["help"],
          skills: ["analysis"],
          keywords: [],
          guidance: "Ask for context.",
        },
      },
    ]);
    const reviewer = vi.fn();
    const reviewSchedulers = [
      createMockReviewScheduler(),
      createMockReviewScheduler(),
    ];

    try {
      const roots = [firstRoot, secondRoot];
      for (const [index, dataRoot] of roots.entries()) {
        const workspaceDir = path.join(dataRoot, "workspace");
        const skillDir = path.join(workspaceDir, "skills", "analysis");
        fs.mkdirSync(skillDir, { recursive: true });
        fs.writeFileSync(
          path.join(skillDir, "SKILL.md"),
          "---\nname: analysis\ndescription: Break down unclear tasks.\n---\n",
        );
        const handlers = createHookHandlers({
          api: {
            config: {},
            runtime: {
              state: { resolveStateDir: () => "/missing-state" },
              agent: { resolveAgentWorkspaceDir: () => workspaceDir },
            },
          } as unknown as OpenClawPluginApi,
          config: () =>
            resolveConfig({
              review: { enabled: true, model: "google/test-review" },
            }),
          refreshLiveConfigFromRuntime: vi.fn(),
          reviewScheduler: reviewSchedulers[index],
          reviewer,
          dataRoot,
          turnAssociations: seedAssociation(),
        });
        await completeAgentTurn(handlers, { messages: [] } as never, {
          sessionId: "session-1",
          agentId: "main",
        });
      }

      expect(reviewSchedulers[0].schedule).toHaveBeenCalledOnce();
      expect(reviewSchedulers[1].schedule).toHaveBeenCalledOnce();
      await reviewSchedulers[0].flush();
      await reviewSchedulers[1].flush();

      for (const dataRoot of roots) {
        const persisted = JSON.parse(
          fs.readFileSync(path.join(dataRoot, "review.json"), "utf8"),
        );
        expect(persisted).toMatchObject({
          schemaVersion: 9,
          processedEvents: {
            [snapshot.eventId]: {
              outcome: "skipped",
            },
          },
        });
      }
    } finally {
      fs.rmSync(firstRoot, { recursive: true, force: true });
      fs.rmSync(secondRoot, { recursive: true, force: true });
    }
  });

  it("constructs a fresh package-root writer for each handler without a data root", async () => {
    const actual = await vi.importActual<
      typeof import("../review/log-writer.js")
    >("../review/log-writer.js");
    const constructedRoots: string[] = [];
    const constructedWriters: IntentReviewLogWriter[] = [];

    class ObservedIntentReviewLogWriter extends actual.IntentReviewLogWriter {
      constructor(dataRoot: string) {
        super(dataRoot);
        constructedRoots.push(dataRoot);
        constructedWriters.push(this);
      }
    }

    vi.doMock("../review/log-writer.js", () => ({
      ...actual,
      IntentReviewLogWriter: ObservedIntentReviewLogWriter,
    }));
    vi.resetModules();

    try {
      const packageReviewPath = path.join(resolvePackageRoot(), "review.json");
      const existingReview = fs.existsSync(packageReviewPath)
        ? fs.readFileSync(packageReviewPath)
        : undefined;
      const { createHookHandlers: createIsolatedHookHandlers } =
        await import("./index.js");
      const deps = {
        api: {} as OpenClawPluginApi,
        config: () => resolveConfig({}),
        refreshLiveConfigFromRuntime: vi.fn(),
      };

      createIsolatedHookHandlers(deps);
      createIsolatedHookHandlers(deps);

      expect(constructedRoots).toEqual([
        resolvePackageRoot(),
        resolvePackageRoot(),
      ]);
      expect(constructedWriters).toHaveLength(2);
      expect(constructedWriters[0]).not.toBe(constructedWriters[1]);
      expect(
        fs.existsSync(packageReviewPath)
          ? fs.readFileSync(packageReviewPath)
          : undefined,
      ).toEqual(existingReview);
    } finally {
      vi.doUnmock("../review/log-writer.js");
      vi.resetModules();
    }
  });
});
