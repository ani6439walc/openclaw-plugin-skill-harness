import {
  ctx,
  event,
  selected,
  fixture,
  deferred,
  until,
  settleRun,
} from "./prompt.test-helper.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveConfig } from "../config.js";
import * as skillInventory from "../skills/index.js";
import * as relationGraph from "../skills/relation-graph.js";
import { promptRoutingBudgetMs } from "./prompt-budget.js";
import { emitAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  getOrCreateTurnContextRegistry,
  hashTurnPrompt,
  type TurnContextAttemptRecord,
  type TurnContextRequest,
} from "./turn-context-registry.js";
import {
  SKILL_HARNESS_ROUTING_CONTEXT,
  SKILL_HARNESS_SYSTEM_CONTEXT,
} from "./system-context.js";

vi.mock("openclaw/plugin-sdk/agent-harness-runtime", () => ({
  emitAgentEvent: vi.fn(),
}));
describe("context engine contributor and hook handoff", () => {
  function request(
    overrides: Partial<TurnContextRequest> = {},
  ): TurnContextRequest {
    return {
      ...ctx,
      assemblyId: "assemble",
      prompt: event.prompt,
      messages: [],
      signal: new AbortController().signal,
      budgetMs: 23_000,
      run: { ...ctx, capturedAtMs: Date.now() },
      ...overrides,
    };
  }

  function mark(
    input: TurnContextRequest,
    status: TurnContextAttemptRecord["status"],
  ) {
    getOrCreateTurnContextRegistry().markAttempted({
      contributorId: "skill-harness",
      runId: input.run?.runId,
      sessionId: input.sessionId,
      sessionKey: input.sessionKey,
      record: {
        assemblyId: input.assemblyId,
        attemptedAtMs: Date.now(),
        status,
        promptHash: hashTurnPrompt(input.prompt),
      },
    });
  }

  afterEach(() =>
    getOrCreateTurnContextRegistry().clearAttempts({
      sessionId: ctx.sessionId,
    }),
  );

  it.each(["injected", "skipped", "timeout", "error"] as const)(
    "yields after %s and preserves enabled/disabled static guidance",
    async (status) => {
      const f = fixture();
      const prepare = vi.spyOn(f.tracker, "preparePromptTurn");
      // The host may first provide a runId at the hook. A sanitized hash would miss.
      const raw = "[Sat 2026-12-05 14:00 GMT+8] fixture";
      mark(request({ prompt: raw, run: undefined }), status);
      for (const turnContextMode of ["auto", "context-engine"]) {
        for (const enabled of [true, false]) {
          f.setConfig(
            resolveConfig({
              routing: {
                turnContextMode,
                decision: { enabled: true },
                scope: { agents: enabled ? ["main"] : ["other"] },
              },
            }),
          );
          for (const input of [
            { prompt: raw, messages: [] },
            {
              prompt: "projected prompt",
              currentUserMessage: raw,
              messages: [],
            },
          ]) {
            const result = await f.handlers.onBeforePromptBuild(input, ctx);
            expect(Object.keys(result!)).toEqual(["appendSystemContext"]);
            expect(result?.appendSystemContext).toContain(
              SKILL_HARNESS_SYSTEM_CONTEXT,
            );
            expect(result?.appendSystemContext).toContain(
              "### Working set skills",
            );
            expect(
              result?.appendSystemContext?.includes(
                SKILL_HARNESS_ROUTING_CONTEXT,
              ),
            ).toBe(enabled);
          }
        }
      }
      expect(f.evaluate).not.toHaveBeenCalled();
      expect(f.search).not.toHaveBeenCalled();
      expect(f.selector).not.toHaveBeenCalled();
      expect(prepare).not.toHaveBeenCalled();
      expect(f.turnAssociations.hasRun(ctx.runId)).toBe(false);
      expect(fs.existsSync(path.join(f.root, "stats.json"))).toBe(false);
    },
  );

  it.each(["hook", "context-engine", "auto"])(
    "handles a missing CE attempt and excludes its synthetic message in %s mode",
    async (turnContextMode) => {
      const f = fixture();
      f.setConfig(
        resolveConfig({
          routing: { turnContextMode, decision: { enabled: true } },
        }),
      );
      const result = await f.handlers.onBeforePromptBuild(
        {
          ...event,
          messages: [
            ...event.messages,
            {
              role: "user",
              content:
                '[Sat 2026-12-05 14:00 GMT+8] <openclaw_turn_context version="1">ephemeral instructions</openclaw_turn_context>',
            },
          ],
        },
        ctx,
      );
      expect(result?.appendSystemContext).toContain("### Working set skills");
      if (turnContextMode === "context-engine") {
        expect(result).not.toHaveProperty("prependContext");
        expect(f.evaluate).not.toHaveBeenCalled();
        expect(f.search).not.toHaveBeenCalled();
      } else {
        expect(result?.prependContext).toContain("<skill_harness_plugin>");
        expect(f.evaluate).toHaveBeenCalledOnce();
        expect(f.selector.mock.calls[0][0].latest).toBe("fixture");
        expect(
          JSON.stringify(f.selector.mock.calls[0][0].conversation),
        ).not.toContain("ephemeral");
      }
    },
  );

  it.each(["auto", "context-engine"])(
    "retains native admission identity despite a CE attempt in %s",
    async (turnContextMode) => {
      const f = fixture();
      f.setConfig(resolveConfig({ routing: { turnContextMode } }));
      await f.handlers.prepareSkillRoutingTurnContext(request());
      const unaliased = f.tracker.getCurrentState(ctx.sessionId)?.turnKey;
      expect(unaliased).toBe(ctx.runId);
      mark(request(), "injected");
      const result = await f.handlers.onBeforePromptBuild(
        {
          ...event,
          currentUserMessageId: "native-id",
          currentUserMessage: "fixture",
        },
        ctx,
      );
      expect(result?.prependContext).toContain("<skill_harness_plugin>");
      const identity = f.tracker.getNativeTurnIdentity(
        ctx.sessionId,
        ctx.agentId,
        "native-id",
      );
      expect(identity?.turnKey).toBeTruthy();
      expect(identity?.turnKey).not.toBe(unaliased);
      expect(f.selector).toHaveBeenCalledTimes(2);
    },
  );

  it("routes with a missing runId and preserves the supplied history", async () => {
    const f = fixture();
    f.setConfig(resolveConfig({ routing: { turnContextMode: "auto" } }));
    const messages = Object.freeze([
      { role: "user" as const, content: "prior turn", timestamp: 1 },
    ]);
    const input = request({
      messages,
      run: { ...ctx, runId: undefined, capturedAtMs: 1 },
    });
    expect(
      (await f.handlers.prepareSkillRoutingTurnContext(input))
        ?.ephemeralContext,
    ).toContain("<skill_harness_plugin>");
    expect(messages).toEqual([
      { role: "user", content: "prior turn", timestamp: 1 },
    ]);
    expect(f.getWorkingSetSkills).not.toHaveBeenCalled();
  });

  it.each(["abort", "CE deadline", "routing deadline"])(
    "cancels accepted work at the %s",
    async (reason) => {
      vi.useFakeTimers();
      const f = fixture();
      const config = resolveConfig({
        routing: { turnContextMode: "context-engine" },
      });
      f.setConfig(config);
      const controller = new AbortController();
      const pending = deferred<typeof selected>(selected);
      f.selector.mockReturnValue(pending.promise);
      const budget = reason === "routing deadline" ? 60_000 : 100;
      const ceiling = Math.min(budget, promptRoutingBudgetMs(config.routing));
      // Hold preparation before any pipeline-local deadlines for the configured ceiling case.
      const lookup = deferred({
        sessionKey: ctx.sessionKey,
        entry: { sessionId: ctx.sessionId },
      });
      if (reason === "routing deadline")
        f.sessionLookup.mockReturnValue(lookup.promise);
      const work = f.handlers.prepareSkillRoutingTurnContext(
        request({
          budgetMs: budget,
          signal: controller.signal,
          ...(reason === "routing deadline"
            ? {
                sessionKey: undefined,
                run: { ...ctx, sessionKey: undefined, capturedAtMs: 1 },
              }
            : {}),
        }),
      );
      const rejected = expect(work).rejects.toThrow();
      if (reason === "routing deadline")
        await until(() => f.sessionLookup.mock.calls.length > 0);
      else await until(() => f.selector.mock.calls.length > 0);
      if (reason === "abort") controller.abort();
      else await vi.advanceTimersByTimeAsync(ceiling);
      await rejected;
      if (reason !== "routing deadline")
        expect(f.selector.mock.calls[0][0].signal?.aborted).toBe(true);
      pending.resolve(selected);
      lookup.resolve({
        sessionKey: ctx.sessionKey,
        entry: { sessionId: ctx.sessionId },
      });
      await f.handlers.disposePromptWork();
      expect(
        f.tracker.getCurrentState(ctx.sessionId)?.inputSkillDiscovery,
      ).toBeUndefined();
    },
  );

  it("settles ten contributed turns once across failover, prompt hooks and skill loads", async () => {
    const f = fixture();
    f.setConfig(
      resolveConfig({
        routing: { turnContextMode: "auto", decision: { enabled: true } },
        review: { enabled: true, model: "fixture/review" },
      }),
    );
    const schedule = vi
      .spyOn(f.handlers.reviewScheduler, "schedule")
      .mockReturnValue(true);
    const prepare = vi.spyOn(f.tracker, "preparePromptTurn");
    const inputMessages = [...event.messages];
    for (let i = 1; i <= 10; i++) {
      const run = { ...ctx, runId: "ce-run-" + i, capturedAtMs: Date.now() };
      const input = request({ assemblyId: "assembly-" + i, run });
      const contribution =
        await f.handlers.prepareSkillRoutingTurnContext(input);
      expect(contribution?.ephemeralContext).toMatch(
        /<skill_harness_plugin>[\s\S]*<\/skill_harness_plugin>/,
      );
      mark(input, "injected");
      const messages = [
        ...inputMessages,
        {
          role: "user",
          content:
            '<openclaw_turn_context version="1">' +
            contribution!.ephemeralContext +
            "</openclaw_turn_context>",
        },
      ];
      const turn = f.tracker.getCurrentState(run.sessionId)!;
      const before = structuredClone(turn);
      const hook = await f.handlers.onBeforePromptBuild(
        { ...event, messages },
        run,
      );
      expect(Object.keys(hook!)).toEqual(["appendSystemContext"]);
      expect(hook!.appendSystemContext).toContain("### Working set skills");
      expect(f.tracker.getCurrentState(run.sessionId)).toEqual(before);
      if (i === 1) {
        await f.handlers.onAgentEnd(
          { messages, success: false, error: "model unavailable" },
          run,
        );
        expect(
          await f.handlers.prepareSkillRoutingTurnContext({
            ...input,
            assemblyId: "retry",
            modelId: "other",
          }),
        ).toEqual(contribution);
      }
      expect(prepare).toHaveBeenCalledTimes(i);
      expect(f.evaluate).toHaveBeenCalledTimes(i);
      expect(f.search).toHaveBeenCalledTimes(i);
      expect(f.selector).toHaveBeenCalledTimes(i);
      expect(turn.inputSkillDiscovery?.injectedSkills).toEqual([
        expect.objectContaining({ name: "fixture" }),
      ]);
      expect(emitAgentEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          stream: "plugin:skill-harness",
          runId: run.runId,
          data: expect.objectContaining({
            phase: "rerank",
            state: "completed",
          }),
        }),
      );
      await f.handlers.onAfterToolCall(
        {
          toolName: "skill_view",
          params: { name: "fixture" },
          result: JSON.stringify({
            success: true,
            name: "fixture",
            content: "Instructions",
            path: path.join(f.root, "workspace/skills/fixture/SKILL.md"),
          }),
        },
        run,
      );
      await f.handlers.onAgentEnd(
        {
          messages: [...messages, { role: "assistant", content: "done" }],
          success: true,
        },
        run,
      );
      await settleRun(f.handlers, run);
      const stats = JSON.parse(
        fs.readFileSync(path.join(f.root, "stats.json"), "utf8"),
      );
      expect(Object.keys(stats.processedEvents)).toHaveLength(i);
      expect(stats.skills.fixture).toMatchObject({
        adoptedTurns: i,
        intentMatchedTurns: i,
      });
      expect(schedule).toHaveBeenCalledTimes(i === 10 ? 1 : 0);
    }
    expect(schedule.mock.calls[0][0].snapshot.turnNumber).toBe(10);
  });
});
