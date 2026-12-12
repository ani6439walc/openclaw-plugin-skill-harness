import {
  ctx,
  event,
  selected,
  fixture,
  deferred,
  until,
  gateResponse,
} from "./prompt.test-helper.js";
import { describe, expect, it, vi } from "vitest";
import { logger } from "../api.js";
import { resolveConfig } from "../config.js";
import * as skillInventory from "../skills/index.js";
import * as relationGraph from "../skills/relation-graph.js";
import { emitAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";

vi.mock("openclaw/plugin-sdk/agent-harness-runtime", () => ({
  emitAgentEvent: vi.fn(),
}));
describe("prompt routing Decision gate", () => {
  function gateFixture(settings: Record<string, unknown> = {}) {
    const f = fixture();
    f.setConfig(
      resolveConfig({
        routing: {
          decision: { enabled: true, timeoutMs: 100 },
          ...settings,
        },
      }),
    );
    return f;
  }

  function request(text: string, id = "gate-admission") {
    return { ...event, currentUserMessage: text, currentUserMessageId: id };
  }

  function pipelineEvent(
    phase: string,
    state: string,
    metadata: Record<string, unknown> = {},
    runId = ctx.runId,
  ) {
    return {
      runId,
      sessionKey: ctx.sessionKey,
      stream: "plugin:skill-harness",
      data: {
        kind: "skill-harness.pipeline",
        phase,
        state,
        sessionKey: ctx.sessionKey,
        ...metadata,
      },
    };
  }

  const emitted = () =>
    vi.mocked(emitAgentEvent).mock.calls.map(([entry]) => entry);

  it.each([undefined, false])(
    "keeps the existing length rule with enabled=%s",
    async (enabled) => {
      const f = fixture();
      if (enabled !== undefined)
        f.setConfig(resolveConfig({ routing: { decision: { enabled } } }));
      const short = await f.handlers.onBeforePromptBuild(request("繼續"), ctx);
      expect(short?.appendSystemContext).toContain("### Working set skills");
      expect(short?.prependContext).toBeUndefined();
      expect(f.search).not.toHaveBeenCalled();
      expect(f.tracker.getCurrentState(ctx.sessionId)).toBeDefined();
      expect(emitted()).toEqual([
        pipelineEvent("pipeline", "skipped", {
          reason: "below_min_trigger_chars",
          decisionReason: "below_min_trigger_chars",
          durationMs: 0,
        }),
      ]);
      await f.handlers.onBeforePromptBuild(request("fixture", "next"), {
        ...ctx,
        runId: "next",
      });
      expect(f.search).toHaveBeenCalledOnce();
      expect(f.evaluate).not.toHaveBeenCalled();
    },
  );

  it("emits a zero-duration skip below the enabled Decision length floor", async () => {
    const f = gateFixture();
    const result = await f.handlers.onBeforePromptBuild(request("  修  "), ctx);
    expect(result?.appendSystemContext).toContain("### Working set skills");
    expect(result?.prependContext).toBeUndefined();
    expect(f.tracker.getCurrentState(ctx.sessionId)).toBeDefined();
    expect(f.evaluate).not.toHaveBeenCalled();
    expect(f.search).not.toHaveBeenCalled();
    expect(emitted()).toEqual([
      pipelineEvent("pipeline", "skipped", {
        reason: "below_min_chars",
        decisionReason: "below_min_chars",
        durationMs: 0,
      }),
    ]);
  });

  it.each([
    ["blank", "  ", {}, ctx],
    ["zero limit", "修", { skills: { search: { limit: 0 } } }, ctx],
    ["ineligible agent", "修", { scope: { agents: ["other"] } }, ctx],
    [
      "ineligible chat",
      "修",
      {},
      { ...ctx, sessionKey: "agent:main:group:123" },
    ],
    ["ineligible session", "修", {}, { ...ctx, trigger: undefined }],
  ] as const)(
    "emits no events for %s",
    async (_label, text, settings, context) => {
      const f = gateFixture(settings);
      const result = await f.handlers.onBeforePromptBuild(
        request(text),
        context,
      );
      expect(result?.appendSystemContext).toContain("### Working set skills");
      expect(result?.prependContext).toBeUndefined();
      expect(f.evaluate).not.toHaveBeenCalled();
      expect(f.search).not.toHaveBeenCalled();
      expect(emitted()).toEqual([]);
    },
  );

  it("routes a short contextual request when the score meets the threshold", async () => {
    const f = gateFixture();
    f.search.mockImplementation(async () => {
      expect(f.evaluate).toHaveBeenCalledOnce();
      return [{ name: "fixture", score: 0.9, semanticScore: 0.9 }];
    });
    const result = await f.handlers.onBeforePromptBuild(
      {
        ...request("繼續"),
        messages: [
          { role: "user", content: "use fixture" },
          { role: "assistant", content: "ready to apply the fixture" },
          { role: "user", content: "繼續" },
        ],
      },
      ctx,
    );
    expect(f.evaluate).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ rubricVersion: "2" }),
    );
    expect(f.search).toHaveBeenCalledOnce();
    expect(f.search).toHaveBeenCalledWith(
      expect.objectContaining({ query: "繼續" }),
    );
    expect(f.selector).toHaveBeenCalledOnce();
    expect(result?.prependContext).toContain("\n- fixture: Fixture skill.");
    expect(emitted().slice(0, 3)).toEqual([
      pipelineEvent("decision", "started"),
      pipelineEvent("decision", "completed", {
        decision: "allow",
        probability: 0.5,
        threshold: 0.5,
        durationMs: expect.any(Number),
      }),
      pipelineEvent("pipeline", "started"),
    ]);
    expect(
      emitted().find((entry) => entry.data.phase === "name-match")?.data,
    ).not.toHaveProperty("reason");
  });

  it("passes the custom recent window to Decision after removing the current user echo", async () => {
    const f = gateFixture({
      queryMode: "recent",
      contextWindow: {
        user: { turns: 3, chars: 40 },
        assistant: { turns: 2, chars: 60 },
      },
    });
    f.evaluate.mockResolvedValue(gateResponse(0.1));
    const messages = ["old", "first", "second"].flatMap((label) => [
      { role: "user", content: label + "u".repeat(80) },
      { role: "assistant", content: label + "a".repeat(80) },
    ]);
    await f.handlers.onBeforePromptBuild(
      {
        ...request("繼續"),
        messages: [
          ...messages,
          {
            role: "user",
            content:
              "<active_memory_plugin>private</active_memory_plugin> 繼續",
          },
        ],
      },
      ctx,
    );
    expect(f.evaluate.mock.calls[0][0].state).toEqual({
      latest_message: "繼續",
      recent_turns: [
        { role: "user", text: "first" + "u".repeat(20) + " (truncated...)" },
        {
          role: "assistant",
          text: "first" + "a".repeat(40) + " (truncated...)",
        },
        { role: "user", text: "second" + "u".repeat(19) + " (truncated...)" },
        {
          role: "assistant",
          text: "second" + "a".repeat(39) + " (truncated...)",
        },
      ],
    });
  });

  it.each([
    { historyLength: 40, expectedTurns: 20 },
    { historyLength: 1_500, expectedTurns: 12 },
  ])(
    "caps full history of $historyLength-unit turns to the newest $expectedTurns turns",
    async ({ historyLength, expectedTurns }) => {
      const f = gateFixture({
        queryMode: "full",
        contextWindow: { user: { turns: 0 }, assistant: { turns: 0 } },
      });
      f.evaluate.mockResolvedValue(gateResponse(0.1));
      const history = Array.from({ length: 32 }, (_, index) => ({
        role: index % 2 === 0 ? "user" : "assistant",
        content: `${index}:`.padEnd(historyLength, "x"),
      }));
      await f.handlers.onBeforePromptBuild(
        {
          ...request("繼續"),
          messages: [...history, { role: "user", content: "繼續" }],
        },
        ctx,
      );
      expect(f.evaluate).toHaveBeenCalledOnce();
      expect(f.evaluate.mock.calls[0][0].state).toEqual({
        latest_message: "繼續",
        recent_turns: history
          .slice(-expectedTurns)
          .map(({ role, content }) => ({
            role,
            text: content.slice(0, 1_000),
          })),
      });
    },
  );

  it("reports a threshold skip without discovery or routing persistence", async () => {
    const f = gateFixture();
    f.evaluate.mockResolvedValue(gateResponse(0.49));
    const merge = vi.spyOn(f.tracker, "mergeTurnAndPersist");
    const graph = vi.spyOn(relationGraph, "createRelationGraphResolver");
    const debug = vi.spyOn(logger, "debug");
    const result = await f.handlers.onBeforePromptBuild(
      request("Hello fixture!"),
      ctx,
    );
    expect(result?.appendSystemContext).toContain("### Working set skills");
    expect(result?.prependContext).toBeUndefined();
    expect(f.evaluate).toHaveBeenCalledOnce();
    expect(f.search).not.toHaveBeenCalled();
    expect(f.selector).not.toHaveBeenCalled();
    expect(graph).not.toHaveBeenCalled();
    expect(emitted()).toEqual([
      pipelineEvent("decision", "started"),
      pipelineEvent("pipeline", "skipped", {
        decision: "skip",
        reason: "below_threshold",
        decisionReason: "below_threshold",
        probability: 0.49,
        threshold: 0.5,
        durationMs: expect.any(Number),
      }),
    ]);
    expect(merge).not.toHaveBeenCalled();
    expect(
      f.tracker.getCurrentState(ctx.sessionId)?.inputSkillDiscovery,
    ).toBeUndefined();
    expect(debug).toHaveBeenCalledWith(
      expect.stringMatching(
        /^routing Decision gate skipped probability=0\.49 threshold=0\.5 durationMs=\d+$/,
      ),
    );
  });

  it.each([
    ["unavailable", "unavailable"],
    ["provider error", "error"],
    ["invalid output", "invalid"],
    ["local deadline", "timeout"],
    ["host deadline", "timeout"],
  ] as const)(
    "uses the length rule and reports %s as %s",
    async (failure, reason) => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const f = gateFixture();
      for (const [text, routes, runId] of [
        ["修好", false, "short-run"],
        ["fix fixture", true, "long-run"],
      ] as const) {
        const host = deferred(gateResponse(0.1));
        if (failure === "unavailable" || failure === "host deadline")
          f.evaluate.mockResolvedValueOnce({
            status: "unavailable",
            reason: failure === "host deadline" ? "deadline" : "transport",
          });
        else if (failure === "provider error")
          f.evaluate.mockRejectedValueOnce(new Error("private provider error"));
        else if (failure === "invalid output")
          f.evaluate.mockResolvedValueOnce(gateResponse(NaN));
        else f.evaluate.mockReturnValueOnce(host.promise);
        const pending = f.handlers.onBeforePromptBuild(request(text, runId), {
          ...ctx,
          runId,
        });
        if (failure === "local deadline") {
          const callCount = routes ? 2 : 1;
          await until(() => f.evaluate.mock.calls.length === callCount);
          await vi.advanceTimersByTimeAsync(100);
          expect(f.evaluate.mock.calls[callCount - 1][1].signal.aborted).toBe(
            true,
          );
        }
        const result = await pending;
        expect(result?.appendSystemContext).toContain("### Working set skills");
        const events = emitted().filter((entry) => entry.runId === runId);
        const started = pipelineEvent("decision", "started", {}, runId);
        const metadata = {
          decision: "fallback",
          decisionReason: reason,
          durationMs: failure === "local deadline" ? 100 : 0,
        };
        if (routes) {
          expect(result?.prependContext).toContain(
            "\n- fixture: Fixture skill.",
          );
          expect(f.search).toHaveBeenCalledOnce();
          expect(events.slice(0, 3)).toEqual([
            started,
            pipelineEvent(
              "decision",
              "completed",
              { ...metadata, reason },
              runId,
            ),
            pipelineEvent("pipeline", "started", {}, runId),
          ]);
        } else {
          expect(result?.prependContext).toBeUndefined();
          expect(f.search).not.toHaveBeenCalled();
          expect(events).toEqual([
            started,
            pipelineEvent(
              "pipeline",
              "skipped",
              {
                ...metadata,
                reason: "below_min_trigger_chars",
              },
              runId,
            ),
          ]);
        }
        host.resolve(gateResponse(0.1));
      }
      expect(f.evaluate).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["legacy", "native"] as const)(
    "shares one gate result across concurrent and later %s rebuilds",
    async (kind) => {
      const f = gateFixture();
      const host = deferred(gateResponse(0.49));
      f.evaluate.mockReturnValue(host.promise);
      const admitted = {
        ...request("Hello fixture!"),
        currentUserMessageId: kind === "native" ? "shared" : undefined,
      };
      const first = f.handlers.onBeforePromptBuild(admitted, ctx);
      await until(() => f.evaluate.mock.calls.length === 1);
      const second = f.handlers.onBeforePromptBuild(admitted, {
        ...ctx,
        runId: kind === "native" ? "rebuild" : ctx.runId,
      });
      await until(() => f.getWorkingSetSkills.mock.calls.length === 2);
      host.resolve(gateResponse(0.49));
      const later = await Promise.all([first, second]);
      later.push(await f.handlers.onBeforePromptBuild(admitted, ctx));
      for (const result of later) {
        expect(result?.appendSystemContext).toContain("### Working set skills");
        expect(result?.prependContext).toBeUndefined();
      }
      expect(f.evaluate).toHaveBeenCalledOnce();
      expect(f.search).not.toHaveBeenCalled();
      expect(emitted().map(({ data }) => [data.phase, data.state])).toEqual([
        ["decision", "started"],
        ["pipeline", "skipped"],
      ]);
    },
  );

  it.each(["hook", "lifecycle", "superseded", "host AbortError"])(
    "stops routing without a length fallback after %s cancellation",
    async (source) => {
      const f = gateFixture();
      const host = deferred(gateResponse(0.5));
      let hookActive = true;
      f.evaluate.mockReturnValue(host.promise);
      if (source === "host AbortError")
        f.evaluate.mockRejectedValueOnce(
          new DOMException("cancelled", "AbortError"),
        );
      const pending = f.handlers.onBeforePromptBuild(request("fixture"), {
        ...ctx,
        hookInvocation: {
          assertActive: () => {
            if (!hookActive) throw new Error("hook expired");
          },
        },
      });
      await until(() => f.evaluate.mock.calls.length > 0);
      if (source === "hook") {
        hookActive = false;
        expect(f.evaluate.mock.calls[0][1].assertCurrent).toThrow(
          "hook expired",
        );
      } else if (source === "lifecycle") {
        f.lifecycle.abort();
      } else if (source === "superseded") {
        await f.handlers.onBeforePromptBuild(request("a", "new"), {
          ...ctx,
          runId: "next",
        });
      }
      const result = await pending;
      expect(result?.appendSystemContext).toContain("### Working set skills");
      expect(result?.prependContext).toBeUndefined();
      if (source !== "host AbortError")
        expect(f.evaluate.mock.calls[0][1].signal.aborted).toBe(true);
      host.resolve(gateResponse(0.5));
      expect(f.search).not.toHaveBeenCalled();
      expect(f.selector).not.toHaveBeenCalled();
      expect(emitted().filter((entry) => entry.runId === ctx.runId)).toEqual([
        pipelineEvent("decision", "started"),
      ]);
    },
  );

  it("keeps the full search and selector budgets after a slow gate", async () => {
    const f = gateFixture();
    const host = deferred(gateResponse(0.5));
    const search = deferred<[]>([]);
    const selection = deferred(selected);
    f.evaluate.mockReturnValue(host.promise);
    f.search.mockReturnValue(search.promise);
    f.selector.mockReturnValue(selection.promise);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const pending = f.handlers.onBeforePromptBuild(request("fixture"), ctx);
    await until(() => f.evaluate.mock.calls.length > 0);
    await vi.advanceTimersByTimeAsync(90);
    host.resolve(gateResponse(0.5));
    await until(() => f.search.mock.calls.length > 0);
    await vi.advanceTimersByTimeAsync(14_999);
    search.resolve([]);
    await until(() => f.selector.mock.calls.length > 0);
    await vi.advanceTimersByTimeAsync(4_999);
    selection.resolve(selected);
    expect((await pending)?.prependContext).toContain(
      "\n- fixture: Fixture skill.",
    );
    expect(emitted()[1]).toEqual(
      pipelineEvent("decision", "completed", {
        decision: "allow",
        probability: 0.5,
        threshold: 0.5,
        durationMs: 90,
      }),
    );
  });
});
