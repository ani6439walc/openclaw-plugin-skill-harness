import type { DecisionBatch } from "openclaw/plugin-sdk/decisions";
import { resolveAgentConfig } from "openclaw/plugin-sdk/agent-scope-runtime";
import type { OpenClawPluginApi } from "../../api.js";
import { logger } from "../../api.js";

const hostUnavailableReasons = new Set<string>([
  "credentials-unavailable",
  "authentication",
  "rate-limited",
  "transport",
  "unsupported-input",
  "invalid-response",
  "disabled",
  "not-configured",
  "retiring",
  "overloaded",
  "circuit-open",
  "deadline",
]);

export function selectDecisionRoute(
  agentModel: unknown,
  getGlobalModel: () => unknown,
): "host" | "legacy" {
  if (typeof agentModel === "string")
    return agentModel.trim() ? "host" : "legacy";
  const globalModel = getGlobalModel();
  return typeof globalModel === "string" && globalModel.trim()
    ? "host"
    : "legacy";
}

/** Check finite data before serialization, without invoking evidence getters. */
function supportedInput(batch: DecisionBatch): boolean {
  let nodes = 0;
  let stringBytes = 0;
  const ancestors = new Set<object>();
  const visit = (value: unknown, depth: number): boolean => {
    if (++nodes > 20_000 || depth > 32) return false;
    if (typeof value === "string") {
      stringBytes += Buffer.byteLength(value, "utf8");
      return stringBytes <= 1_048_576;
    }
    if (value === null || typeof value === "boolean") return true;
    if (typeof value === "number") return Number.isFinite(value);
    if (typeof value !== "object" || ancestors.has(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    const array = Array.isArray(value);
    if (
      array
        ? prototype !== Array.prototype
        : prototype !== null && prototype !== Object.prototype
    )
      return false;
    if (Object.getOwnPropertySymbols(value).length) return false;
    ancestors.add(value);
    try {
      const keys = Object.getOwnPropertyNames(value);
      if (array && keys.length !== value.length + 1) return false;
      for (const key of keys) {
        if (array && key === "length") continue;
        stringBytes += Buffer.byteLength(key, "utf8");
        if (stringBytes > 1_048_576) return false;
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (
          !descriptor?.enumerable ||
          !("value" in descriptor) ||
          !visit(descriptor.value, depth + 1)
        )
          return false;
      }
      return true;
    } finally {
      ancestors.delete(value);
    }
  };
  if (!visit(batch, 0)) return false;
  const questionCount = Object.keys(batch.questions).length;
  return (
    questionCount > 0 &&
    questionCount <= 256 &&
    Buffer.byteLength(JSON.stringify(batch), "utf8") <= 1_048_576
  );
}

export type DecisionFallbackReason =
  "timeout" | "unavailable" | "error" | "invalid";

type SelectionOutcome =
  | { status: "ok"; result: unknown }
  | { status: "fallback"; reason: DecisionFallbackReason };

type SelectionParams = {
  api: OpenClawPluginApi;
  agentId: string;
  batch: DecisionBatch;
  signal: AbortSignal;
  timeoutMs: number;
  purpose?: string;
  rubricVersion?: string;
  assertCurrent?: () => void;
  assertActive?: () => void;
  legacy?: () => Promise<unknown>;
};

export async function evaluateSelection(
  params: SelectionParams,
): Promise<unknown> {
  const outcome = await evaluateSelectionWithOutcome(params);
  return outcome.status === "ok" ? outcome.result : undefined;
}

export async function evaluateSelectionWithOutcome(
  params: SelectionParams,
): Promise<SelectionOutcome> {
  const assertActive = () => {
    params.signal.throwIfAborted();
    params.assertActive?.();
    params.assertCurrent?.();
  };
  params.signal.throwIfAborted();
  try {
    assertActive();
    if (!supportedInput(params.batch)) {
      logger.warn("selection unavailable reason=unsupported-input");
      return { status: "fallback", reason: "unavailable" };
    }
    const config = params.api.config;
    const route = selectDecisionRoute(
      resolveAgentConfig(config, params.agentId)?.decisionModel,
      () => config.agents?.defaults?.decisionModel,
    );
    assertActive();
    if (route === "legacy") {
      if (!params.legacy) {
        logger.warn("selection unavailable route=legacy reason=not-configured");
        return { status: "fallback", reason: "unavailable" };
      }
      const result = await params.legacy();
      assertActive();
      return { status: "ok", result };
    }
    const outcome = await params.api.runtime.decisions.evaluate(params.batch, {
      agentId: params.agentId,
      purpose: params.purpose ?? "skill-harness.unified-selection",
      rubricVersion: params.rubricVersion ?? "2",
      timeoutMs: Math.min(params.timeoutMs, 30_000),
      signal: params.signal,
      ...(params.assertCurrent ? { assertCurrent: params.assertCurrent } : {}),
    });
    assertActive();
    if (outcome?.status === "ok")
      return { status: "ok", result: outcome.result };
    const reason =
      outcome?.status === "unavailable" &&
      hostUnavailableReasons.has(outcome.reason)
        ? outcome.reason
        : "invalid-response";
    logger.warn(
      `selection unavailable route=host reason=${reason} questionCount=${Object.keys(params.batch.questions).length}`,
    );
    if (outcome?.status === "unavailable") {
      return {
        status: "fallback",
        reason: reason === "deadline" ? "timeout" : "unavailable",
      };
    }
    return { status: "fallback", reason: "invalid" };
  } catch (error) {
    params.signal.throwIfAborted();
    params.assertCurrent?.();
    if (error instanceof Error && error.name === "AbortError") throw error;
    logger.warn("selection unavailable reason=operation-failed");
    return { status: "fallback", reason: "error" };
  }
}
