import type { OpenClawPluginApi } from "../../api.js";
import type { ResolvedSkillHarnessPluginConfig } from "../types.js";
import {
  extractRecentTurns,
  sanitizePromptInput,
} from "./conversation-turns.js";
import {
  readBooleanAnswers,
  type BooleanDecisionBatch,
} from "./selection-batch.js";
import {
  evaluateSelectionWithOutcome,
  type DecisionFallbackReason,
} from "./selection-runtime.js";
import { evaluateTypeSafeBooleanBatch } from "./typesafe-boolean.js";

const questionKey = "needs_skill_routing";

function buildGateBatch(
  latest: string,
  messages: unknown[] | undefined,
  contextTurns: number,
): BooleanDecisionBatch {
  const state: BooleanDecisionBatch["state"] = {
    latest_message: latest.slice(0, 4_000),
  };
  if (contextTurns > 0) {
    const turns = extractRecentTurns(messages);
    const last = turns.at(-1);
    if (last?.role === "user" && last.text === sanitizePromptInput(latest))
      turns.pop();
    if (turns.length)
      state.recent_turns = turns.slice(-contextTurns).map(({ role, text }) => ({
        role,
        text: text.slice(0, 500),
      }));
  }
  return {
    state,
    questions: {
      [questionKey]: {
        type: "boolean",
        instructions:
          "Should the assistant search and route reusable skills or playbooks before answering the latest user message?",
        criteria: {
          true: "The message asks the assistant to execute a concrete task where a specialized skill, workflow, style guide, tool, or playbook could help (including coding, debugging, ops/infra, writing/editing/copywriting, design, research, comparison, document conversion, or external tool actions).",
          false:
            "Casual chitchat, greetings, acknowledgements, emotional conversation, simple opinion chat, or pure personal memory recall with no task workflow.",
        },
      },
    },
  };
}

type RoutingDecisionResult =
  | { status: "ok"; probability: number }
  | { status: "fallback"; reason: DecisionFallbackReason };

/** A failed evaluation falls back to the caller's length policy. Cancellation rejects. */
export async function evaluateRoutingDecisionGate(params: {
  api: OpenClawPluginApi;
  config: ResolvedSkillHarnessPluginConfig;
  agentId: string;
  latestUserMessage: string;
  messages: unknown[] | undefined;
  signal: AbortSignal;
  assertCurrent: () => void;
  trackEvaluation?: (evaluation: Promise<unknown>) => void;
}): Promise<RoutingDecisionResult> {
  const { api, config } = params;
  const { timeoutMs, contextTurns } = config.routing.decision;
  const parent = api.lifecycle?.signal
    ? AbortSignal.any([params.signal, api.lifecycle.signal])
    : params.signal;
  parent.throwIfAborted();
  params.assertCurrent();

  const controller = new AbortController();
  const signal = AbortSignal.any([parent, controller.signal]);
  const timeout = new DOMException(
    "Skill routing Decision gate expired",
    "TimeoutError",
  );
  const deadline = performance.now() + timeoutMs;
  const assertCurrent = () => {
    try {
      parent.throwIfAborted();
      params.assertCurrent();
      if (performance.now() >= deadline) controller.abort(timeout);
      signal.throwIfAborted();
    } catch (error) {
      controller.abort(error);
      throw error;
    }
  };
  let onAbort!: () => void;
  const cancellation = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const timer = setTimeout(() => controller.abort(timeout), timeoutMs);
  try {
    const batch = buildGateBatch(
      params.latestUserMessage.trim(),
      params.messages,
      contextTurns,
    );
    const endpoint = config.decisionModel;
    const evaluation = evaluateSelectionWithOutcome({
      api,
      agentId: params.agentId,
      batch,
      signal,
      timeoutMs,
      purpose: "skill-harness.routing-decision-gate",
      rubricVersion: "1",
      assertCurrent,
      legacy: endpoint?.model
        ? () =>
            evaluateTypeSafeBooleanBatch({ batch, endpoint, signal, timeoutMs })
        : undefined,
    });
    params.trackEvaluation?.(evaluation);
    const outcome = await Promise.race([evaluation, cancellation]);
    assertCurrent();
    if (outcome.status === "fallback") return outcome;
    const probability = readBooleanAnswers(batch, outcome.result)?.[
      questionKey
    ];
    return probability === undefined
      ? { status: "fallback", reason: "invalid" }
      : { status: "ok", probability };
  } catch (error) {
    parent.throwIfAborted();
    params.assertCurrent();
    if (error === timeout) return { status: "fallback", reason: "timeout" };
    if (
      signal.aborted ||
      (error instanceof Error && error.name === "AbortError")
    )
      throw error;
    return { status: "fallback", reason: "error" };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}
