import {
  TypeSafeClient,
  type JsonValue as VendorJsonValue,
} from "@typesafe-ai/sdk";
import type { JsonValue } from "openclaw/plugin-sdk/decisions";
import { logger } from "../../api.js";
import { normalizeTypeSafeBaseUrl } from "../qmd/provider-resolver.js";
import type { QmdEndpointConfig } from "../types.js";
import type { BooleanDecisionBatch } from "./selection-batch.js";

function mutableJson(value: JsonValue): VendorJsonValue {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(mutableJson);
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, mutableJson(entry)]),
  );
}

/** Adapt Decision Boolean batches to the plugin TypeSafe endpoint. */
export async function evaluateTypeSafeBooleanBatch({
  batch,
  endpoint,
  client: clientOverride,
  signal,
  timeoutMs,
}: {
  batch: BooleanDecisionBatch;
  endpoint?: QmdEndpointConfig;
  client?: TypeSafeClient;
  signal: AbortSignal;
  timeoutMs: number;
}): Promise<unknown> {
  if (!endpoint?.model) {
    logger.warn("selection unavailable route=legacy reason=not-configured");
    return undefined;
  }
  signal.throwIfAborted();
  const client =
    clientOverride ??
    new TypeSafeClient({
      apiKey: endpoint.apiKey,
      baseURL: normalizeTypeSafeBaseUrl(endpoint.baseUrl) || undefined,
      defaultModel: endpoint.model,
      timeout: timeoutMs,
      retry: { maxRetries: 0 },
      compression: false,
      logLevel: "off",
    });
  const questions = Object.fromEntries(
    Object.entries(batch.questions).map(([key, question]) => [
      key,
      { ...question, type: "noul" as const },
    ]),
  );
  const response: unknown = await client.systemOne(
    {
      state: Object.fromEntries(
        Object.entries(batch.state).map(([key, value]) => [
          key,
          mutableJson(value),
        ]),
      ),
      model: endpoint.model,
      questions,
    },
    { signal, timeout: timeoutMs, retry: { maxRetries: 0 } },
  );
  if (
    !response ||
    typeof response !== "object" ||
    !("answers" in response) ||
    !response.answers ||
    typeof response.answers !== "object" ||
    Array.isArray(response.answers)
  )
    return undefined;
  const answers: Record<string, { type: "boolean"; probabilityTrue: unknown }> =
    Object.create(null);
  for (const [key, answer] of Object.entries(response.answers)) {
    if (
      !answer ||
      typeof answer !== "object" ||
      !("type" in answer) ||
      answer.type !== "noul" ||
      !("noul" in answer)
    )
      return undefined;
    answers[key] = { type: "boolean", probabilityTrue: answer.noul };
  }
  return { answers };
}
