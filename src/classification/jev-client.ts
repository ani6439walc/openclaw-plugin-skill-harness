import type { TypeSafeClient } from "@typesafe-ai/sdk";
import { evaluateSelection } from "./selection-runtime.js";
import type { OpenClawPluginApi } from "../../api.js";
import { logger } from "../../api.js";
import { evaluateTypeSafeBooleanBatch } from "./typesafe-boolean.js";
import type {
  ResolvedSkillHarnessPluginConfig,
  RoutingLlmResult,
} from "../types.js";

import {
  type SelectionInput,
  buildSelectionBatch,
  parseSelectionResult,
} from "./selection-batch.js";
export type JevUnifiedRoutingParams = SelectionInput & {
  api: OpenClawPluginApi;
  config: ResolvedSkillHarnessPluginConfig;
  agentId: string;
  sessionKey?: string;
  sessionId?: string;
  messageProvider?: string;
  channelId?: string;
  modelRef?: { provider: string; model: string };
  client?: TypeSafeClient;
  dataRoot?: string;
  signal?: AbortSignal;
  assertActive?: () => void;
};

/** One batch for all candidate kinds; provider errors never open a second route. */
export async function runJevUnifiedRouting(
  params: JevUnifiedRoutingParams,
): Promise<RoutingLlmResult | undefined> {
  const signal = AbortSignal.any([
    ...(params.signal ? [params.signal] : []),
    ...(params.api.lifecycle?.signal ? [params.api.lifecycle.signal] : []),
  ]);
  try {
    signal.throwIfAborted();
    params.assertActive?.();
    const batch = buildSelectionBatch(params);
    if (Object.keys(batch.questions).length === 0) {
      return parseSelectionResult(params, params.config, { answers: {} });
    }
    const timeoutMs = params.config.routing.timeoutMs;
    const response = await evaluateSelection({
      api: params.api,
      agentId: params.agentId,
      batch,
      signal,
      timeoutMs,
      assertActive: params.assertActive,
      legacy: () =>
        evaluateTypeSafeBooleanBatch({
          batch,
          endpoint: params.config.decisionModel,
          client: params.client,
          signal,
          timeoutMs,
        }),
    });
    signal.throwIfAborted();
    params.assertActive?.();
    const result = parseSelectionResult(params, params.config, response);
    if (response && !result)
      logger.warn("selection unavailable reason=invalid-response");
    return result;
  } catch {
    signal.throwIfAborted();
    logger.warn("selection unavailable reason=operation-failed");
    return undefined;
  }
}
