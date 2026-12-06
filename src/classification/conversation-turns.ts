import {
  ROUTING_ADVISORY_HEADER,
  ROUTING_ADVISORY_INTENT_ONLY_HEADER,
  ROUTING_ADVISORY_SKILLS_ONLY_HEADER,
  ROUTING_ADVISORY_LEGACY_HEADER,
} from "../constants.js";
import type { RecentTurn } from "../types.js";
import {
  extractTextContent,
  isConversationMessage,
  isInterSessionUserMessage,
  promptRepresentsMessage,
} from "./conversation-provenance.js";

// Historical turns can also contain a standalone advisory header.
const LEGACY_ROUTING_ADVISORY_SKILLS_ONLY_HEADER =
  "Inferred relevant skills from conversation (advisory, non-user input; load with `skill_view` if relevant):";
const LEGACY_ROUTING_ADVISORY_SKILLS_AND_EXPERIENCES_HEADER =
  "Inferred relevant skills and experiences from conversation (advisory, non-user input; load with `skill_view` or `skill_experience` if relevant):";
const LEGACY_ROUTING_ADVISORY_EXPERIENCES_ONLY_HEADER =
  "Inferred relevant experiences from conversation (advisory, non-user input; load with `skill_experience` if relevant):";

const OPENCLAW_ASSEMBLED_CONTEXT_HEADER =
  "OpenClaw assembled context for this turn:";
const EMBEDDED_OPENCLAW_ASSEMBLED_CONTEXT_PATTERN = new RegExp(
  `${OPENCLAW_ASSEMBLED_CONTEXT_HEADER}\\s*<conversation_context>`,
);
const CONTEXT_WARNINGS_HEADER = "--- Context Warnings ---";
const ATTACHED_CONTEXT_HEADER = "--- Attached Context ---";
const CONVERSATION_CONTEXT_END_TAG = "</conversation_context>";
const OPENCLAW_TIMESTAMP_ENVELOPE_PATTERN =
  /^\[[A-Za-z]{3} \d{4}-\d{2}-\d{2} \d{2}:\d{2}[^\]]*\]\s*/;

// Build per call: the /g flag mutates lastIndex on shared RegExp instances.
function routingBlock(): RegExp {
  return /<skill_harness_plugin\b[^>]*>[\s\S]*?<\/skill_harness_plugin>\s*/gi;
}

function stripTurnContext(text: string): string {
  return text.replace(
    /<openclaw_turn_context\b[^>]*>[\s\S]*?<\/openclaw_turn_context>/gi,
    " ",
  );
}

export function sanitizeConversationText(text: string): string {
  return stripTurnContext(text)
    .replace(OPENCLAW_TIMESTAMP_ENVELOPE_PATTERN, " ")
    .split(ROUTING_ADVISORY_HEADER)
    .join(" ")
    .split(ROUTING_ADVISORY_INTENT_ONLY_HEADER)
    .join(" ")
    .split(ROUTING_ADVISORY_SKILLS_ONLY_HEADER)
    .join(" ")
    .split(LEGACY_ROUTING_ADVISORY_SKILLS_ONLY_HEADER)
    .join(" ")
    .split(LEGACY_ROUTING_ADVISORY_SKILLS_AND_EXPERIENCES_HEADER)
    .join(" ")
    .split(LEGACY_ROUTING_ADVISORY_EXPERIENCES_ONLY_HEADER)
    .join(" ")
    .split(ROUTING_ADVISORY_LEGACY_HEADER)
    .join(" ")
    .replace(
      /<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>[\s\S]*?<<<END_OPENCLAW_INTERNAL_CONTEXT>>>/gi,
      " ",
    )
    .replace(routingBlock(), " ")
    .replace(
      /(?:Context:\s*)?<(active_memory_plugin|hindsight_memory_plugin)\b[^>]*>[\s\S]*?<\/\1>/gi,
      " ",
    )
    .replace(
      /(?:Conversation info|Sender)(?: \(untrusted metadata\):|: ⟦openclaw:ctx⟧)\s*```json[\s\S]*?```\s*/gi,
      " ",
    )
    .replace(/^\s*System:\s*\[[^\]]+\]\s*Model switched to .*$/gim, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function sanitizePromptInput(text: string): string {
  const input = stripTurnContext(text).trimStart();
  const assembledContextIndex = input.startsWith(
    OPENCLAW_ASSEMBLED_CONTEXT_HEADER,
  )
    ? 0
    : input.search(EMBEDDED_OPENCLAW_ASSEMBLED_CONTEXT_PATTERN);
  if (assembledContextIndex === -1) {
    return sanitizeConversationText(input);
  }
  const prompt = input.slice(assembledContextIndex);

  const conversationEndIndex = prompt.lastIndexOf(CONVERSATION_CONTEXT_END_TAG);
  if (conversationEndIndex === -1) return "";
  const requestMatch = /^\s*Current user request:\s*/.exec(
    prompt.slice(conversationEndIndex + CONVERSATION_CONTEXT_END_TAG.length),
  );
  if (!requestMatch) return "";

  const requestStart =
    conversationEndIndex +
    CONVERSATION_CONTEXT_END_TAG.length +
    requestMatch.index +
    requestMatch[0].length;
  const contextEnd = [
    prompt.indexOf(CONTEXT_WARNINGS_HEADER, requestStart),
    prompt.indexOf(ATTACHED_CONTEXT_HEADER, requestStart),
  ]
    .filter((index) => index !== -1)
    .sort((left, right) => left - right)[0];
  return sanitizeConversationText(prompt.slice(requestStart, contextEnd));
}

export const sanitizeHistoricalIntentInput = sanitizePromptInput;

function isToolStep({
  role,
  content,
}: {
  role?: unknown;
  content?: unknown;
}): boolean {
  return (
    role === "toolResult" ||
    (role === "assistant" &&
      Array.isArray(content) &&
      content.some(
        (part) =>
          isConversationMessage(part) &&
          "type" in part &&
          (part.type === "toolCall" || part.type === "tool_use"),
      ))
  );
}

function isHeartbeatMessage(role: string, text: string): boolean {
  const trimmed = text.trim();
  if (role === "assistant" && trimmed === "HEARTBEAT_OK") return true;
  return role === "user" && trimmed.toLowerCase().includes("heartbeat poll");
}

function isTurnContextMessage(text: string): boolean {
  return (
    text.includes("<openclaw_turn_context") && !sanitizeConversationText(text)
  );
}

export function extractRecentTurns(
  messages: unknown[] | undefined,
  options?: { finalRepliesOnly?: boolean },
): RecentTurn[] {
  if (!Array.isArray(messages)) return [];
  if (options?.finalRepliesOnly) {
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (
        !isConversationMessage(message) ||
        typeof message.role !== "string" ||
        message.role === "system" ||
        (message.role === "user" &&
          isTurnContextMessage(extractTextContent(message.content)))
      )
        continue;
      if (isToolStep(message)) return [];
      break;
    }
  }

  const turns: RecentTurn[] = [];
  let pendingUser: RecentTurn | undefined;
  let skipNextAssistant = false;

  for (const message of messages) {
    if (!isConversationMessage(message)) continue;
    const role = message.role;
    if (role !== "user" && role !== "assistant") continue;
    if (options?.finalRepliesOnly && isToolStep(message)) continue;

    const rawText = extractTextContent(message.content);
    const text =
      role === "user"
        ? sanitizePromptInput(rawText)
        : sanitizeConversationText(rawText);
    if (!text || isHeartbeatMessage(role, text)) continue;

    if (role === "user") {
      if (isInterSessionUserMessage(message)) {
        skipNextAssistant = true;
        continue;
      }
      skipNextAssistant = false;
      pendingUser = { role: "user", text };
    } else if (skipNextAssistant) {
      skipNextAssistant = false;
    } else if (pendingUser) {
      turns.push(pendingUser);
      turns.push({ role: "assistant", text });
      pendingUser = undefined;
    }
  }

  if (pendingUser) turns.push(pendingUser);
  return turns;
}

export function extractLatestUserMessage(
  messages: unknown[] | undefined,
  prompt?: string,
): string {
  let latestUserMessage = "";

  if (Array.isArray(messages)) {
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (
        !isConversationMessage(message) ||
        message.role !== "user" ||
        isInterSessionUserMessage(message)
      ) {
        continue;
      }
      const text = sanitizePromptInput(extractTextContent(message.content));
      if (text && !isHeartbeatMessage("user", text)) {
        latestUserMessage = text;
        break;
      }
    }
  }

  if (
    latestUserMessage &&
    (!prompt ||
      isTurnContextMessage(prompt) ||
      promptRepresentsMessage(prompt, latestUserMessage))
  ) {
    return latestUserMessage;
  }
  return prompt ? sanitizePromptInput(prompt) : latestUserMessage;
}
