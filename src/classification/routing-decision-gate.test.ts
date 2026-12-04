import { TypeSafeClient } from "@typesafe-ai/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawPluginApi } from "../../api.js";
import { resolveConfig } from "../config.js";
import type { RecentTurn } from "../types.js";
import { evaluateRoutingDecisionGate } from "./routing-decision-gate.js";

vi.mock("@typesafe-ai/sdk", () => ({ TypeSafeClient: vi.fn() }));

const question = {
  type: "boolean",
  instructions:
    "Should the assistant search and route reusable skills or playbooks before answering the latest user message?",
  criteria: {
    true: "The message asks the assistant to execute a concrete task where a specialized skill, workflow, style guide, tool, or playbook could help (including coding, debugging, ops/infra, writing/editing/copywriting, design, research, comparison, document conversion, or external tool actions).",
    false:
      "Casual chitchat, greetings, acknowledgements, declines/cancellations, emotional conversation, simple opinion chat, or pure personal memory recall (asking what the user previously said/liked/saved) with no task workflow.",
  },
};

function response(probabilityTrue: unknown) {
  return {
    status: "ok",
    result: {
      answers: { needs_skill_routing: { type: "boolean", probabilityTrue } },
    },
  };
}

function fixture(agentModel: string | undefined = "host/model") {
  const evaluate = vi.fn().mockResolvedValue(response(0.75));
  const config = resolveConfig({
    routing: { decision: { enabled: true, timeoutMs: 100 } },
    decisionModel: { model: "legacy-model" },
  });
  const controller = new AbortController();
  const lifecycle = new AbortController();
  const assertCurrent = vi.fn();
  const conversation: RecentTurn[] = [
    { role: "user", text: "older" },
    { role: "assistant", text: "older answer" },
    { role: "user", text: "please fix" },
    { role: "assistant", text: "proposed fix" },
    { role: "user", text: "繼續" },
  ];
  const params = {
    api: {
      config: {
        agents: {
          defaults: { decisionModel: "host/global" },
          entries: { main: { decisionModel: agentModel } },
        },
      },
      lifecycle: { signal: lifecycle.signal },
      runtime: { decisions: { evaluate } },
    } as unknown as OpenClawPluginApi,
    agentId: "main",
    latestUserMessage: "  繼續  ",
    conversation,
    config,
    signal: controller.signal,
    assertCurrent,
  };
  return { controller, lifecycle, evaluate, params, assertCurrent };
}

afterEach(() => {
  if (vi.isFakeTimers()) expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("routing Decision gate", () => {
  it("sends the supplied conversation and V2 rubric with the host options", async () => {
    const f = fixture();
    expect(await evaluateRoutingDecisionGate(f.params)).toEqual({
      status: "ok",
      probability: 0.75,
    });
    expect(f.evaluate).toHaveBeenCalledExactlyOnceWith(
      {
        state: {
          latest_message: "繼續",
          recent_turns: [
            { role: "user", text: "older" },
            { role: "assistant", text: "older answer" },
            { role: "user", text: "please fix" },
            { role: "assistant", text: "proposed fix" },
          ],
        },
        questions: { needs_skill_routing: question },
      },
      {
        purpose: "skill-harness.routing-decision-gate",
        rubricVersion: "2",
        agentId: "main",
        timeoutMs: 100,
        signal: expect.any(AbortSignal),
        assertCurrent: expect.any(Function),
      },
    );
    expect(f.params.conversation.at(-1)).toEqual({
      role: "user",
      text: "繼續",
    });
    expect(TypeSafeClient).not.toHaveBeenCalled();
  });

  it("bounds evidence in UTF-16 units, keeping a distinct preceding user message", async () => {
    const f = fixture();
    const text = "🐱".repeat(2_100);
    await evaluateRoutingDecisionGate({
      ...f.params,
      latestUserMessage: `  ${text}  `,
      conversation: [{ role: "user", text: "🐶".repeat(600) }],
    });
    expect(f.evaluate.mock.calls[0][0].state).toEqual({
      latest_message: "🐱".repeat(2_000),
      recent_turns: [{ role: "user", text: "🐶".repeat(500) }],
    });
  });

  it.each([
    { conversation: [] },
    { conversation: [{ role: "user", text: "繼續" }] },
  ])(
    "omits history when no preceding turns remain ($conversation)",
    async ({ conversation }) => {
      const f = fixture();
      await evaluateRoutingDecisionGate({
        ...f.params,
        conversation,
      });
      expect(f.evaluate.mock.calls[0][0].state).toEqual({
        latest_message: "繼續",
      });
    },
  );

  it("drops only a trailing user echo of the sanitized latest message", async () => {
    const f = fixture();
    const prior = [
      { role: "user", text: "繼續" },
      { role: "assistant", text: "繼續" },
    ];
    await evaluateRoutingDecisionGate({
      ...f.params,
      latestUserMessage:
        "<active_memory_plugin>metadata</active_memory_plugin> 繼續",
      conversation: [...prior, { role: "user", text: "繼續" }],
    });
    expect(f.evaluate.mock.calls[0][0].state.recent_turns).toEqual(prior);
  });

  it("keeps a chronological tail without shortening a turn to fill the remaining budget", async () => {
    const f = fixture();
    const newest = Array.from({ length: 12 }, (_, index) => ({
      role: "assistant",
      text: String(index % 10).repeat(990),
    }));
    await evaluateRoutingDecisionGate({
      ...f.params,
      conversation: [
        { role: "user", text: "older" },
        { role: "assistant", text: "x".repeat(121) },
        ...newest,
      ],
    });
    expect(f.evaluate.mock.calls[0][0].state.recent_turns).toEqual(newest);
  });

  it("uses the plugin TypeSafe transport with noul and zero retries on the legacy route", async () => {
    const f = fixture(" ");
    const systemOne = vi.fn().mockResolvedValue({
      answers: { needs_skill_routing: { type: "noul", noul: 0 } },
    });
    vi.mocked(TypeSafeClient).mockImplementation(function () {
      return { systemOne } as unknown as TypeSafeClient;
    });
    expect(await evaluateRoutingDecisionGate(f.params)).toEqual({
      status: "ok",
      probability: 0,
    });
    expect(f.evaluate).not.toHaveBeenCalled();
    expect(TypeSafeClient).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        defaultModel: "legacy-model",
        timeout: 100,
        retry: { maxRetries: 0 },
      }),
    );
    expect(systemOne).toHaveBeenCalledExactlyOnceWith(
      {
        model: "legacy-model",
        state: expect.objectContaining({ latest_message: "繼續" }),
        questions: { needs_skill_routing: { ...question, type: "noul" } },
      },
      {
        signal: expect.any(AbortSignal),
        timeout: 100,
        retry: { maxRetries: 0 },
      },
    );
  });

  it.each([
    ["transport", "unavailable"],
    ["invalid-response", "unavailable"],
    ["deadline", "timeout"],
  ])(
    "maps host unavailability %s to %s without calling TypeSafe",
    async (reason, fallback) => {
      const f = fixture();
      f.evaluate.mockResolvedValue({ status: "unavailable", reason });
      expect(await evaluateRoutingDecisionGate(f.params)).toEqual({
        status: "fallback",
        reason: fallback,
      });
      expect(f.evaluate).toHaveBeenCalledOnce();
      expect(TypeSafeClient).not.toHaveBeenCalled();
    },
  );

  it("reports unavailable on the legacy route without a model", async () => {
    const f = fixture(" ");
    delete f.params.config.decisionModel;
    expect(await evaluateRoutingDecisionGate(f.params)).toEqual({
      status: "fallback",
      reason: "unavailable",
    });
    expect(f.evaluate).not.toHaveBeenCalled();
    expect(TypeSafeClient).not.toHaveBeenCalled();
  });

  it.each([
    undefined,
    {},
    response(NaN),
    response(Infinity),
    response(-0.1),
    response(1.1),
    response("0.75"),
    response(undefined),
  ])("reports invalid for a malformed host outcome %j", async (outcome) => {
    const f = fixture();
    f.evaluate.mockResolvedValue(outcome);
    expect(await evaluateRoutingDecisionGate(f.params)).toEqual({
      status: "fallback",
      reason: "invalid",
    });
    expect(TypeSafeClient).not.toHaveBeenCalled();
  });

  it("reports invalid for a malformed legacy response", async () => {
    const f = fixture(" ");
    const systemOne = vi.fn().mockResolvedValue({});
    vi.mocked(TypeSafeClient).mockImplementation(function () {
      return { systemOne } as unknown as TypeSafeClient;
    });
    expect(await evaluateRoutingDecisionGate(f.params)).toEqual({
      status: "fallback",
      reason: "invalid",
    });
    expect(systemOne).toHaveBeenCalledOnce();
    expect(f.evaluate).not.toHaveBeenCalled();
  });

  it("falls open at its own deadline, even if the host never settles", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.evaluate.mockImplementation(() => new Promise(() => {}));
    const pending = evaluateRoutingDecisionGate(f.params);
    const { signal, assertCurrent } = f.evaluate.mock.calls[0][1];
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toEqual({ status: "fallback", reason: "timeout" });
    expect(signal.aborted).toBe(true);
    expect(assertCurrent).toThrow();
    expect(TypeSafeClient).not.toHaveBeenCalled();
  });

  it.each(["controller", "lifecycle"] as const)(
    "cancels stalled evaluation on %s abort",
    async (owner) => {
      vi.useFakeTimers();
      const f = fixture();
      f.evaluate.mockImplementation(() => new Promise(() => {}));
      const pending = evaluateRoutingDecisionGate(f.params);
      const assertion = expect(pending).rejects.toMatchObject({
        name: "AbortError",
      });
      f[owner].abort();
      await assertion;
      expect(f.evaluate.mock.calls[0][1].signal.aborted).toBe(true);
    },
  );

  it("propagates a host AbortError, and classifies ordinary provider errors", async () => {
    const f = fixture();
    const error = new DOMException("cancelled", "AbortError");
    f.evaluate
      .mockRejectedValueOnce(error)
      .mockRejectedValueOnce(new Error("provider error"));
    await expect(evaluateRoutingDecisionGate(f.params)).rejects.toBe(error);
    expect(await evaluateRoutingDecisionGate(f.params)).toEqual({
      status: "fallback",
      reason: "error",
    });
    expect(TypeSafeClient).not.toHaveBeenCalled();
  });

  it("revokes host authority if the owning hook becomes inactive", async () => {
    const f = fixture();
    const error = new Error("hook expired");
    f.evaluate.mockImplementation(async (_batch, options) => {
      f.assertCurrent.mockImplementation(() => {
        throw error;
      });
      options.assertCurrent();
      return response(0.75);
    });
    await expect(evaluateRoutingDecisionGate(f.params)).rejects.toBe(error);
    expect(f.evaluate.mock.calls[0][1].signal.aborted).toBe(true);
  });
});
