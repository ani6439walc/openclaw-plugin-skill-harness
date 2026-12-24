import { extractToolText } from "../classification/index.js";
import {
  isCompletePrimitiveField,
  scanTruncatedJsonObjectPrefix,
} from "../session/truncated-json.js";

const STRUCTURED_RESULT_TOOL_NAMES = new Set([
  "skill_list",
  "skill_search",
  "skill_view",
]);

function hasNonEmptyErrorValue(record: Record<string, unknown>): boolean {
  return (
    record.success !== true &&
    typeof record.error === "string" &&
    record.error.trim().length > 0
  );
}

export function resolveToolCallKey(params: {
  toolCallId?: string;
  runId?: string;
  sessionId?: string;
  sessionKey?: string;
}): string | undefined {
  return params.toolCallId;
}

export function resolveToolResultText(message: unknown): string {
  if (message === undefined || message === null) return "";
  if (typeof message === "object") {
    const content = (message as { content?: unknown }).content;
    if (Array.isArray(content)) {
      const text = content
        .map((block) => {
          if (typeof block === "string") return block;
          if (typeof block === "object" && block !== null) {
            const blockText = (block as { text?: unknown }).text;
            if (typeof blockText === "string") return blockText;
          }
          return "";
        })
        .join("\n")
        .trim();
      if (text) return text;
    }
  }
  const text = extractToolText(message);
  return typeof text === "string" ? text : "";
}

export function isToolResultError(
  message: unknown,
  toolName?: string,
): boolean {
  if (
    typeof message === "object" &&
    message !== null &&
    ((message as { isError?: unknown }).isError === true ||
      (message as { success?: unknown }).success === false)
  ) {
    return true;
  }

  if (!toolName || !STRUCTURED_RESULT_TOOL_NAMES.has(toolName)) return false;

  if (typeof message === "object" && message !== null) {
    const details = (message as { details?: unknown }).details;
    if (
      typeof details === "object" &&
      details !== null &&
      !Array.isArray(details)
    ) {
      const detailsRecord = details as Record<string, unknown>;
      if (
        detailsRecord.isError === true ||
        detailsRecord.success === false ||
        hasNonEmptyErrorValue(detailsRecord)
      ) {
        return true;
      }
    }
  }

  const output = resolveToolResultText(message);
  if (!output) return false;
  try {
    const parsed = JSON.parse(output) as unknown;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return false;
    }
    const record = parsed as Record<string, unknown>;
    return record.success === false || hasNonEmptyErrorValue(record);
  } catch {
    const prefix = scanTruncatedJsonObjectPrefix(output);
    if (!prefix) return false;
    const success = prefix.fields.get("success");
    if (isCompletePrimitiveField(success)) {
      if (success.value === false) return true;
      if (success.value === true) return false;
    }
    const error = prefix.fields.get("error");
    if (!error) return false;
    if (isCompletePrimitiveField(error)) {
      return typeof error.value === "string" && error.value.trim().length > 0;
    }
    return (
      !error.complete &&
      error.kind === "string" &&
      error.prefix.trim().length > 0
    );
  }
}
