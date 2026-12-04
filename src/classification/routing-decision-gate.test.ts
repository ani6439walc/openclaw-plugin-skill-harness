import { TypeSafeClient } from "@typesafe-ai/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawPluginApi } from "../../api.js";
import { resolveConfig } from "../config.js";
import { evaluateRoutingDecisionGate } from "./routing-decision-gate.js";

vi.mock("@typesafe-ai/sdk", () => ({ TypeSafeClient: vi.fn() }));

const question = {
  type: "boolean",
  instructions:
    "Should the assistant search and route reusable skills or playbooks before answering the latest user message?",
  criteria: {
    true: "The message asks the assistant to execute a concrete task where a specialized skill, workflow, style guide, tool, or playbook could help (including coding, debugging, ops/infra, writing/editing/copywriting, design, research, comparison, document conversion, or external tool actions).",
    false:
      "Casual chitchat, greetings, acknowledgements, emotional conversation, simple opinion chat, or pure personal memory recall with no task workflow.",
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
    messages: [
      { role: "user", content: "older" },
      { role: "assistant", content: "older answer" },
      {
        role: "user",
        content:
          "<active_memory_plugin>private</active_memory_plugin> please fix",
      },
      { role: "assistant", content: "proposed fix" },
      { role: "user", content: "繼續" },
    ],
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
  it("sends the calibrated question and sanitized preceding context with the host options", async () => {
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
            { role: "user", text: "please fix" },
            { role: "assistant", text: "proposed fix" },
          ],
        },
        questions: { needs_skill_routing: question },
      },
      {
        purpose: "skill-harness.routing-decision-gate",
        rubricVersion: "1",
        agentId: "main",
        timeoutMs: 100,
        signal: expect.any(AbortSignal),
        assertCurrent: expect.any(Function),
      },
    );
    expect(TypeSafeClient).not.toHaveBeenCalled();
  });

  it("bounds evidence in UTF-16 units, keeping a distinct preceding user message", async () => {
    const f = fixture();
    const text = "🐱".repeat(2_100);
    await evaluateRoutingDecisionGate({
      ...f.params,
      latestUserMessage: `  ${text}  `,
      messages: [{ role: "user", content: "🐶".repeat(300) }],
    });
    expect(f.evaluate.mock.calls[0][0].state).toEqual({
      latest_message: "🐱".repeat(2_000),
      recent_turns: [{ role: "user", text: "🐶".repeat(250) }],
    });
  });

  it.each([0, 2])(
    "omits history when disabled or empty (%s)",
    async (contextTurns) => {
      const f = fixture();
      f.params.config.routing.decision.contextTurns = contextTurns;
      await evaluateRoutingDecisionGate({
        ...f.params,
        messages:
          contextTurns === 0
            ? f.params.messages
            : [{ role: "user", content: "繼續" }],
      });
      expect(f.evaluate.mock.calls[0][0].state).toEqual({
        latest_message: "繼續",
      });
    },
  );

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
