import { formatErrorDiagnostic } from "../error-diagnostics.js";
import path from "node:path";
import * as fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import type { RecentTurn } from "../types.js";
import type { ReviewSnapshot, ReviewState } from "../review/types.js";
import { parseInertYamlFrontmatter } from "../skills/frontmatter.js";
import { logger } from "../api.js";
import {
  sessionsDirPath,
  sessionsPath,
  fileExists,
  readJsonFile,
  withFileLock,
  writeJsonAtomic,
} from "../file-utils.js";
import { sanitizePromptInput } from "../classification/conversation.js";
import {
  isCompletePrimitiveField,
  scanTruncatedJsonObjectPrefix,
} from "./truncated-json.js";

const MIN_UNMARKED_TRUNCATED_SKILL_VIEW_CHARS = 1_000;

export interface ExtractSkillInfoOptions {
  resolveSkillPath?: (skillName: string) => string | undefined;
}

export const SESSION_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_COMPLETED_HISTORY = 16;
const MAX_CACHED_SESSIONS = 256;
export const SESSION_CHECKPOINT_WAIT_MS = 250;

export type CheckpointResult = "persisted" | "lock-busy" | "failed";
export interface SkillRecord {
  name: string;
  path: string;
  description?: string;
}

export interface ToolResultFallback {
  /** Extracted from the complete tool result before its stored preview is truncated. */
  skillUsed?: SkillRecord;
  toolCallId: string;
  name: string;
  params: Record<string, unknown>;
  result?: string;
  error?: string;
  success?: boolean;
  durationMs?: number;
}

export type SkillCollectionKind = "meta" | "body" | "references";

export type InputSkillDiscovery = {
  relationDecisions?: import("../skills/related.js").RelationDecision[];
  relatedCandidates?: string[];
  nameCandidates: number;
  retrievalAttempted: boolean;
  retrievalCandidates: number;
  retrievalSemanticScores: number[];
  candidateCount: number;
  injectedSkills: Array<{
    name: string;
    sources?: string[];
    source:
      "name-match" | "direct-retrieval" | "intent-matched" | "related-declared";
    collections?: SkillCollectionKind[];
    topCollection?: SkillCollectionKind;
  }>;
  retrievalCollections?: Record<SkillCollectionKind, number>;
  injectedCollections?: Record<SkillCollectionKind, number>;
  fallbackReason?:
    | "name-channel-unavailable"
    | "retrieval-timeout"
    | "retrieval-unavailable"
    | "empty-pool";
  durationMs: number;
};

export interface IntentState {
  input?: RecentTurn[];
  trigger?: string;
  result?: {
    intent: string;
    confidence: number;
    reason?: string;
    keywords?: string[];
  };
  intentMatchedSkills?: string[];
  inputSkillDiscovery?: InputSkillDiscovery;
  [key: string]: unknown;
}

export interface SessionState {
  nativeAdmissionDigest?: string;
  skillTurnNumber?: number;
  /** Distinguishes repeated anonymous inputs before an exact terminal notification. */
  assistantReplyObserved?: true;
  turnKey?: string;
  input?: string;
  matchedSkills?: string[];
  confidence?: number;
  inputSkillDiscovery?: InputSkillDiscovery;
  intent?: IntentState;
  skillsUsed?: SkillRecord[];
  toolCalls?: Array<{
    toolCallId?: string;
    name: string;
    params: Record<string, unknown>;
    result?: string;
    error?: string;
    success?: boolean;
    durationMs?: number;
  }>;
  result?: string;
  error?: string;
  timestamps?: {
    start?: string;
    end?: string;
  };
}

export interface SessionData {
  skillTurnCount?: number;
  sessionId: string;
  sessionKey?: string;
  agentId?: string;
  current: SessionState;
  history?: SessionState[];
}

export interface PromptTurnIdentity {
  sessionKey?: string;
  turnKey: string;
  reused: boolean;
  finalized?: true;
}

export type PromptTurnPrepareResult =
  | { status: "applied"; identity: PromptTurnIdentity }
  | { status: "reused"; identity: PromptTurnIdentity }
  | { status: "ambiguous" }
  | { status: "retryable-failure" };

type PersistedPromptTurnPrepareResult = Exclude<
  PromptTurnPrepareResult,
  { status: "retryable-failure" }
>;

function digestNativeAdmission(
  sessionId: string,
  agentId: string,
  admissionId: string,
): string {
  // The SDK identity is opaque. Encode the raw tuple, including empty strings.
  return createHash("sha256")
    .update(JSON.stringify([agentId, sessionId, admissionId]))
    .digest("hex");
}

function findNativeTurn(
  session: SessionData,
  digest: string,
): PromptTurnIdentity | "ambiguous" | undefined {
  const turns = [...(session.history ?? []), session.current];
  const matches = turns.filter((turn) => turn.nativeAdmissionDigest === digest);
  if (!matches.length) return;
  const match = matches[0];
  const turnKey = match.turnKey;
  if (
    matches.length !== 1 ||
    !turnKey?.trim() ||
    turns.some((turn) => turn !== match && turn.turnKey === turnKey)
  )
    return "ambiguous";
  return {
    turnKey,
    reused: true,
    sessionKey: session.sessionKey?.trim() || undefined,
    ...(match.timestamps?.end ? { finalized: true as const } : {}),
  };
}

export function resolveTurnEventId(
  sessionId: string,
  state: Pick<SessionState, "turnKey" | "timestamps">,
): string | undefined {
  const turnKey = state.turnKey?.trim();
  if (turnKey) return `${sessionId}:turn:${turnKey}`;
  const start = state.timestamps?.start;
  return start ? `${sessionId}:${start}` : undefined;
}

function truncate(value: string | undefined, maxChars: number) {
  return value?.slice(0, maxChars);
}

function sanitizeReviewInput(value: string | undefined): string | undefined {
  if (!value) return;
  return truncate(sanitizePromptInput(value), 1000) || undefined;
}

const REVIEW_PARAM_MAX_CHARS = 500;

// URL fields can carry access grants in any part of the value.
const SAFE_REVIEW_PARAM_KEYS = new Set([
  "command",
  "cwd",
  "filePath",
  "file_path",
  "keywords",
  "limit",
  "name",
  "offset",
  "path",
  "pattern",
  "query",
  "show_evidence",
  "show_related",
  "show_stats",
  "skillName",
  "source",
  "workdir",
]);

const JSON_REVIEW_PARAM_KEYS = new Set(["keywords"]);

const SENSITIVE_REVIEW_PARAM_KEY_PATTERN =
  /api[_-]?key|authorization|body|content|cookie|credential|headers|password|prompt|secret|text|token/i;

const SENSITIVE_REVIEW_PARAM_VALUE_PATTERNS = [
  /[a-z][a-z0-9+.-]*:\/\/[^\s/?#@]+@/i,
  /\bauthorization["']?\s*[:=]|\bbearer\s+\S/i,
  /(?:\b|_)(?:api[-_]?key|(?:access[-_]?|refresh[-_]?|auth[-_]?)?token|password|passwd|secret|credential|client[-_]?secret)["']?\s*[:=]/i,
  /--(?:api[-_]?key|(?:access[-_]?|refresh[-_]?|auth[-_]?)?token|password|passwd|secret|credential|client[-_]?secret)\s+\S/i,
  /-----(?:BEGIN|END) [A-Z0-9 ]*PRIVATE KEY-----/i,
  /\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|ASIA)[A-Za-z0-9_-]+/,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/,
];

function hasSensitiveToolValue(value: string): boolean {
  // Decode ASCII escapes for detection only, including embedded query keys.
  const decoded = value.replace(/%([a-f0-9]{2})/gi, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
  return SENSITIVE_REVIEW_PARAM_VALUE_PATTERNS.some(
    (pattern) => pattern.test(value) || pattern.test(decoded),
  );
}

function stringifyReviewParamValue(
  value: unknown,
  key?: string,
): string | undefined {
  if (typeof value === "string") {
    return hasSensitiveToolValue(value)
      ? undefined
      : truncate(value, REVIEW_PARAM_MAX_CHARS);
  }
  if (typeof value === "number" || typeof value === "boolean")
    return String(value);
  if (!Array.isArray(value)) return;
  const values = value
    .map((item) => stringifyReviewParamValue(item))
    .filter((item): item is string => Boolean(item));
  return truncate(
    key && JSON_REVIEW_PARAM_KEYS.has(key)
      ? JSON.stringify(values)
      : values.join(", "),
    REVIEW_PARAM_MAX_CHARS,
  );
}

export function sanitizeToolParamsForReview(
  params: Record<string, unknown>,
): Record<string, string> | undefined {
  if (!params || typeof params !== "object" || Array.isArray(params)) return;
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(params)) {
    if (SENSITIVE_REVIEW_PARAM_KEY_PATTERN.test(key)) continue;
    if (!SAFE_REVIEW_PARAM_KEYS.has(key)) continue;
    const stringified = stringifyReviewParamValue(value, key);
    if (stringified) sanitized[key] = stringified;
  }
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

// Allocate once under the session file lock. Completion order can differ from
// prompt order when overlapping runs finish or a staged tool result lands late.
function recordSkillTurn(session: SessionData, turn: SessionState): boolean {
  if (turn.skillTurnNumber !== undefined || !turn.timestamps?.end) return false;
  const recommended = turn.matchedSkills ?? turn.intent?.intentMatchedSkills;
  const hasRecommendation =
    Array.isArray(recommended) &&
    recommended.some((name) => typeof name === "string" && name.trim());
  const hasLoad =
    Array.isArray(turn.skillsUsed) &&
    turn.skillsUsed.some(
      (skill) => typeof skill?.name === "string" && skill.name.trim(),
    );
  if (!hasRecommendation && !hasLoad) return false;
  session.skillTurnCount = (session.skillTurnCount ?? 0) + 1;
  turn.skillTurnNumber = session.skillTurnCount;
  return true;
}

function initializeSkillTurnCount(session: SessionData): void {
  if (session.skillTurnCount !== undefined) return;
  session.skillTurnCount = 0;
  const seen = new Set<string>();
  for (const turn of [...(session.history ?? []), session.current]) {
    const id = resolveTurnEventId(session.sessionId, turn);
    if (id && !seen.has(id) && recordSkillTurn(session, turn)) seen.add(id);
  }
}

function trimCompletedHistory(session: SessionData): void {
  if (!session.history || session.history.length <= MAX_COMPLETED_HISTORY)
    return;
  const completed = session.history
    .slice()
    .reverse()
    .filter((turn) => turn.timestamps?.end)
    .sort((left, right) =>
      (right.timestamps?.end ?? "").localeCompare(left.timestamps?.end ?? ""),
    );
  if (completed.length <= MAX_COMPLETED_HISTORY) return;
  const keep = new Set(completed.slice(0, MAX_COMPLETED_HISTORY));
  session.history = session.history.filter(
    (turn) => !turn.timestamps?.end || keep.has(turn),
  );
}

function observedReplyToCurrentInput(
  session: SessionData,
  recent: readonly RecentTurn[],
): boolean {
  const input = session.current.input?.trim();
  if (
    !input ||
    session.current.assistantReplyObserved ||
    session.current.timestamps?.end
  )
    return false;
  return (
    recent.filter(
      (turn, index) =>
        turn.role === "user" &&
        turn.text.trim() === input &&
        recent[index + 1]?.role === "assistant" &&
        recent[index + 1].text.trim(),
    ).length === 1 &&
    !session.history?.some((turn) => turn.input?.trim() === input)
  );
}

function createReviewState(
  state: SessionState,
  options?: { preserveFullResult?: boolean },
): ReviewState {
  const matchedSkills =
    state.matchedSkills ?? state.intent?.intentMatchedSkills;
  return {
    input: sanitizeReviewInput(state.input),
    matchedSkills: matchedSkills ? [...matchedSkills] : undefined,
    skillsUsed: state.skillsUsed?.map((skill) => ({ ...skill })),
    toolCalls: state.toolCalls?.map((call) => ({
      name: call.name,
      params: sanitizeToolParamsForReview(call.params),
      error: truncate(call.error, 500),
      success: typeof call.success === "boolean" ? call.success : undefined,
      durationMs: call.durationMs,
    })),
    result: options?.preserveFullResult
      ? state.result
      : truncate(state.result, 1500),
    error: truncate(state.error, 500),
    timestamps: state.timestamps ? { ...state.timestamps } : undefined,
  };
}

const RETIRED_INTENT_STATE_FIELDS = new Set([
  "instructionText",
  "recommendedSkills",
]);
const RETIRED_INTENTION_RESULT_FIELDS = new Set([
  "topic",
  "topicChanged",
  "topicChangeReason",
]);

function isCurrentSessionState(value: unknown): value is SessionState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const state = value as Record<string, unknown>;
  if (state.intent === undefined) return true;
  if (
    state.intent === null ||
    typeof state.intent !== "object" ||
    Array.isArray(state.intent)
  )
    return false;
  const intent = state.intent as Record<string, unknown>;
  if (
    Object.keys(intent).some((field) => RETIRED_INTENT_STATE_FIELDS.has(field))
  )
    return false;
  const result = intent.result;
  return !(
    result &&
    typeof result === "object" &&
    !Array.isArray(result) &&
    Object.keys(result).some((field) =>
      RETIRED_INTENTION_RESULT_FIELDS.has(field),
    )
  );
}

function isCurrentSessionData(value: unknown): value is SessionData {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const session = value as Record<string, unknown>;
  if (typeof session.sessionId !== "string" || !session.sessionId) return false;
  if (!isCurrentSessionState(session.current)) return false;
  return (
    session.history === undefined ||
    (Array.isArray(session.history) &&
      session.history.every(isCurrentSessionState))
  );
}

export function extractSkillInfo(
  toolName: string,
  toolParams: Record<string, unknown>,
  toolResult: unknown,
  options?: ExtractSkillInfoOptions,
): SkillRecord | undefined {
  if (toolName === "skill_view") {
    return extractSkillViewInfo(toolParams, toolResult, options);
  }

  if (toolName === "exec") {
    return extractExecSkillInfo(toolParams, toolResult);
  }

  if (toolName !== "read") return;
  const filePath = toolParams.path;
  if (typeof filePath !== "string" || !filePath.endsWith("SKILL.md")) return;

  return extractSkillInfoFromMarkdown(filePath, toolResult);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractResultTextFromObject(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (!isPlainRecord(value)) return null;
  const content = value.content;
  if (!Array.isArray(content)) return null;
  const text = content
    .map((block) => {
      if (typeof block === "string") return block;
      if (isPlainRecord(block) && typeof block.text === "string") {
        return block.text;
      }
      return "";
    })
    .join("\n")
    .trim();
  return text || null;
}

function extractCompleteSkillViewRecord(
  record: Record<string, unknown>,
  expectedNameLower: string | undefined,
): SkillRecord | undefined {
  if (
    record.review_inspection === true ||
    record.file !== undefined ||
    record.file_path !== undefined ||
    record.error !== undefined ||
    record.success !== true ||
    typeof record.name !== "string" ||
    !record.name.trim()
  ) {
    return;
  }
  if (
    expectedNameLower &&
    record.name.trim().toLowerCase() !== expectedNameLower
  ) {
    return;
  }
  if (typeof record.content !== "string" || !record.content.trim()) return;
  const skillPath =
    typeof record.path === "string" && record.path.trim()
      ? record.path
      : typeof record.skill_dir === "string" && record.skill_dir.trim()
        ? path.join(record.skill_dir, "SKILL.md")
        : undefined;
  if (!skillPath) return;
  return {
    name: record.name,
    path: skillPath,
    description:
      typeof record.description === "string" ? record.description : undefined,
  };
}

function extractTruncatedSkillViewText(
  text: string,
  expectedNameLower: string | undefined,
  options?: ExtractSkillInfoOptions,
): SkillRecord | undefined {
  const scanned = scanTruncatedJsonObjectPrefix(text);
  if (!scanned || !scanned.truncated) return;
  if (
    !scanned.hadTruncationMarker &&
    text.length < MIN_UNMARKED_TRUNCATED_SKILL_VIEW_CHARS
  ) {
    return;
  }

  const { fields } = scanned;
  const reviewInspection = fields.get("review_inspection");
  if (
    reviewInspection !== undefined &&
    !(
      isCompletePrimitiveField(reviewInspection) &&
      reviewInspection.value === false
    )
  ) {
    return;
  }
  if (fields.has("relation_review")) return;

  const fileField = fields.get("file");
  if (
    fileField !== undefined &&
    !(isCompletePrimitiveField(fileField) && fileField.value === null)
  ) {
    return;
  }
  const filePathField = fields.get("file_path");
  if (
    filePathField !== undefined &&
    !(isCompletePrimitiveField(filePathField) && filePathField.value === null)
  ) {
    return;
  }
  const errorField = fields.get("error");
  if (
    errorField !== undefined &&
    !(isCompletePrimitiveField(errorField) && errorField.value === null)
  ) {
    return;
  }

  const successField = fields.get("success");
  if (!isCompletePrimitiveField(successField) || successField.value !== true) {
    return;
  }

  const nameField = fields.get("name");
  if (
    !isCompletePrimitiveField(nameField) ||
    typeof nameField.value !== "string" ||
    !nameField.value.trim()
  ) {
    return;
  }
  const name = nameField.value;
  if (expectedNameLower && name.trim().toLowerCase() !== expectedNameLower) {
    return;
  }

  const contentField = fields.get("content");
  if (!contentField) return;
  if (isCompletePrimitiveField(contentField)) {
    if (typeof contentField.value !== "string" || !contentField.value.trim()) {
      return;
    }
  } else if (
    contentField.complete ||
    contentField.kind !== "string" ||
    !contentField.prefix.trim()
  ) {
    return;
  }

  const pathField = fields.get("path");
  const skillDirField = fields.get("skill_dir");
  const descriptionField = fields.get("description");
  const resolvedPath =
    isCompletePrimitiveField(pathField) &&
    typeof pathField.value === "string" &&
    pathField.value.trim()
      ? pathField.value
      : isCompletePrimitiveField(skillDirField) &&
          typeof skillDirField.value === "string" &&
          skillDirField.value.trim()
        ? path.join(skillDirField.value, "SKILL.md")
        : (options?.resolveSkillPath?.(name) ?? "");

  return {
    name,
    path: resolvedPath,
    description:
      isCompletePrimitiveField(descriptionField) &&
      typeof descriptionField.value === "string"
        ? descriptionField.value
        : undefined,
  };
}

function extractSkillViewInfo(
  toolParams: Record<string, unknown>,
  toolResult: unknown,
  options?: ExtractSkillInfoOptions,
): SkillRecord | undefined {
  if (
    toolParams.review_inspection === true ||
    toolParams.file_path !== undefined ||
    toolParams.file !== undefined
  ) {
    return;
  }
  const expectedNameLower =
    typeof toolParams.name === "string" && toolParams.name.trim()
      ? toolParams.name.trim().toLowerCase()
      : undefined;

  if (isPlainRecord(toolResult)) {
    if (toolResult.isError === true) return;
    const details = toolResult.details;
    if (isPlainRecord(details)) {
      if (
        details.isError === true ||
        details.review_inspection === true ||
        details.file !== undefined ||
        details.file_path !== undefined ||
        details.error !== undefined ||
        details.success === false
      ) {
        return;
      }
      if ("success" in details) {
        return extractCompleteSkillViewRecord(details, expectedNameLower);
      }
    }
    if ("success" in toolResult) {
      return extractCompleteSkillViewRecord(toolResult, expectedNameLower);
    }
  }

  const text = extractResultTextFromObject(toolResult);
  if (text === null) return;

  try {
    const parsed = JSON.parse(text) as unknown;
    if (!isPlainRecord(parsed)) return;
    return extractCompleteSkillViewRecord(parsed, expectedNameLower);
  } catch {
    return extractTruncatedSkillViewText(text, expectedNameLower, options);
  }
}

function extractSkillInfoFromMarkdown(
  filePath: string,
  toolResult: unknown,
): SkillRecord | undefined {
  const text = typeof toolResult === "string" ? toolResult : null;
  if (text === null) return;

  // Tool results may be truncated before the closing frontmatter delimiter.
  // The YAML frontmatter parser treats that as malformed YAML and logs a noisy
  // warning even though the underlying SKILL.md file is valid. Only parse
  // complete YAML frontmatter captured in the tool result.
  if (!/^\uFEFF?---(?:yaml|yml)?\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/i.test(text))
    return;

  try {
    const parsed = parseInertYamlFrontmatter(text);
    if (typeof parsed.data?.name === "string" && parsed.data.name.trim()) {
      return {
        name: parsed.data.name,
        path: filePath,
        description:
          typeof parsed.data.description === "string"
            ? parsed.data.description
            : undefined,
      };
    }
  } catch (err) {
    logger.warn(
      formatErrorDiagnostic("not valid skill markdown with frontmatter", err),
    );
  }
  return;
}

function extractExecSkillInfo(
  toolParams: Record<string, unknown>,
  toolResult: unknown,
): SkillRecord | undefined {
  const command = toolParams.command;
  if (typeof command !== "string") return;

  const filePath = extractTrailingSkillPath(command);
  if (!filePath) return;

  return extractSkillInfoFromMarkdown(filePath, toolResult);
}

function extractTrailingSkillPath(command: string): string | undefined {
  const trimmed = command.trim();
  const match = trimmed.match(/(?:^|\s)(["']?)(\S*SKILL\.md)\1$/);
  return match?.[2];
}

function mergeUniqueSkills(
  existing: SkillRecord[] | undefined,
  additions: Iterable<SkillRecord | undefined>,
): SkillRecord[] | undefined {
  const merged = existing ? existing.map((skill) => ({ ...skill })) : [];
  const byName = new Map(merged.map((skill, index) => [skill.name, index]));

  for (const skill of additions) {
    if (!skill) continue;
    const existingIndex = byName.get(skill.name);
    if (existingIndex !== undefined) {
      const current = merged[existingIndex];
      if (!current.path && skill.path) current.path = skill.path;
      if (!current.description && skill.description) {
        current.description = skill.description;
      }
      continue;
    }
    byName.set(skill.name, merged.length);
    merged.push({ ...skill });
  }

  return merged.length > 0 ? merged : undefined;
}

function appendToolCalls(
  current: SessionState,
  toolCalls: readonly (NonNullable<SessionState["toolCalls"]>[number] & {
    skillUsed?: SkillRecord;
  })[],
): boolean {
  if (toolCalls.length === 0) return false;

  const existing = current.toolCalls ?? [];
  const seen = new Set(
    existing.flatMap((call) => (call.toolCallId ? [call.toolCallId] : [])),
  );
  const additions: NonNullable<SessionState["toolCalls"]> = [];
  const loads: SkillRecord[] = [];
  for (const { skillUsed, ...call } of toolCalls) {
    if (call.toolCallId) {
      if (seen.has(call.toolCallId)) continue;
      seen.add(call.toolCallId);
    }
    additions.push({
      ...call,
      params: sanitizeToolParamsForReview(call.params) ?? {},
    });
    if (call.success === false || call.error !== undefined) continue;
    const skill =
      (call.success === true ? skillUsed : undefined) ??
      extractSkillInfo(call.name, call.params, call.result);
    if (skill) loads.push(skill);
  }
  if (!additions.length) return false;
  existing.push(...additions);
  current.toolCalls = existing;
  if (loads.length)
    current.skillsUsed = mergeUniqueSkills(current.skillsUsed, loads);
  return true;
}

function mergeSessionState(
  current: SessionState,
  data: Partial<SessionState>,
): void {
  if (data.input !== undefined) current.input = data.input;
  if (data.matchedSkills !== undefined)
    current.matchedSkills = [...data.matchedSkills];
  if (data.confidence !== undefined) current.confidence = data.confidence;
  if (data.inputSkillDiscovery !== undefined)
    current.inputSkillDiscovery = data.inputSkillDiscovery;
  if (data.intent) {
    if (!current.intent) current.intent = {};
    if (data.intent.input !== undefined)
      current.intent.input = data.intent.input;
    if (data.intent.trigger !== undefined)
      current.intent.trigger = data.intent.trigger;
    if (data.intent.result !== undefined)
      current.intent.result = data.intent.result;
    if (data.intent.intentMatchedSkills !== undefined) {
      current.intent.intentMatchedSkills = [...data.intent.intentMatchedSkills];
    }
    if (data.intent.routingEvidence !== undefined) {
      current.intent.routingEvidence = data.intent.routingEvidence;
    }
    if (data.intent.inputSkillDiscovery !== undefined) {
      current.intent.inputSkillDiscovery = data.intent.inputSkillDiscovery;
    }
  }
  if (data.result !== undefined) current.result = data.result;
  if (data.error !== undefined) current.error = data.error;
  if (data.timestamps) {
    current.timestamps = { ...(current.timestamps ?? {}), ...data.timestamps };
  }
  if (data.toolCalls) appendToolCalls(current, data.toolCalls);
  if (data.skillsUsed) {
    current.skillsUsed = mergeUniqueSkills(current.skillsUsed, data.skillsUsed);
  }
}

export class SessionTracker {
  private pluginRoot: string;
  private sessionData: Map<string, SessionData> = new Map();

  private constructor(pluginRoot: string) {
    this.pluginRoot = pluginRoot;
  }

  private readonly stagedToolData = new Map<
    string,
    Map<string, Partial<SessionState>>
  >();
  private disposed = false;

  static create(pluginRoot: string): SessionTracker {
    const tracker = new SessionTracker(path.resolve(pluginRoot));
    tracker.loadSessionsFromDisk();
    return tracker;
  }

  dispose(): void {
    this.disposed = true;
    this.sessionData.clear();
    this.stagedToolData.clear();
  }

  private cacheSession(session: SessionData): void {
    if (this.disposed) return;
    this.sessionData.delete(session.sessionId);
    this.sessionData.set(session.sessionId, session);
    if (this.sessionData.size <= MAX_CACHED_SESSIONS) return;
    const entries = [...this.sessionData];
    const inactive = entries.find(
      ([id, value]) =>
        !this.stagedToolData.has(id) &&
        [value.current, ...(value.history ?? [])].every(
          (turn) => !turn.turnKey || turn.timestamps?.end,
        ),
    );
    const candidate =
      inactive ?? entries.find(([id]) => !this.stagedToolData.has(id));
    if (candidate) this.sessionData.delete(candidate[0]);
  }

  private getCachedSession(sessionId: string): SessionData | undefined {
    const session = this.sessionData.get(sessionId);
    if (session) {
      this.sessionData.delete(sessionId);
      this.sessionData.set(sessionId, session);
    }
    return session;
  }

  private stageToolData(
    sessionId: string,
    turnKey: string,
    data: Partial<SessionState>,
  ): "applied" | "stale" {
    const session = this.getCachedSession(sessionId);
    const matches =
      session &&
      [session.current, ...(session.history ?? [])].filter(
        (turn) => turn.turnKey === turnKey,
      );
    if (
      this.disposed ||
      (matches && (matches.length !== 1 || matches[0].timestamps?.end))
    )
      return "stale";
    const staged =
      this.stagedToolData.get(sessionId) ??
      new Map<string, Partial<SessionState>>();
    let turn = staged.get(turnKey);
    if (!turn) {
      turn = {};
      staged.set(turnKey, turn);
      this.stagedToolData.set(sessionId, staged);
    }
    mergeSessionState(turn, data);
    return "applied";
  }

  private loadSessionsFromDisk(): void {
    const sessionsDir = sessionsDirPath(this.pluginRoot);
    if (!fileExists(sessionsDir)) {
      return;
    }
    const cutoffMs = Date.now() - SESSION_RETENTION_MS;

    const files = fs.readdirSync(sessionsDir);
    for (const file of files) {
      if (!file.endsWith(".json")) {
        continue;
      }

      const filePath = path.join(sessionsDir, file);
      try {
        if (fs.statSync(filePath).mtimeMs < cutoffMs) continue;
        const sessionData = readJsonFile<unknown>(filePath);
        if (!isCurrentSessionData(sessionData)) continue;
        initializeSkillTurnCount(sessionData);
        trimCompletedHistory(sessionData);
        this.cacheSession(sessionData);
      } catch (err) {
        logger.warn(formatErrorDiagnostic("failed to load session file", err));
      }
    }
  }

  hasIntentData(sessionId: string): boolean {
    const session = this.getCachedSession(sessionId);
    return !!session?.current?.intent?.result;
  }

  private withStagedTools(sessionId: string, turn: SessionState): SessionState {
    const staged =
      turn.turnKey && this.stagedToolData.get(sessionId)?.get(turn.turnKey);
    if (!staged) return turn;
    const copy = { ...turn, toolCalls: turn.toolCalls?.slice() };
    mergeSessionState(copy, staged);
    return copy;
  }

  getCurrentState(sessionId: string): SessionState | undefined {
    const current = this.getCachedSession(sessionId)?.current;
    return current && this.withStagedTools(sessionId, current);
  }

  getTurnState(sessionId: string, turnKey: string): SessionState | undefined {
    const session = this.getCachedSession(sessionId);
    if (!session) return;
    const matches = [session.current, ...(session.history ?? [])].filter(
      (state) => state.turnKey === turnKey,
    );
    return matches.length === 1
      ? structuredClone(this.withStagedTools(sessionId, matches[0]))
      : undefined;
  }

  private async mutateSession<T>(params: {
    sessionId: string;
    maxWaitMs?: number;
    mutate: (session: SessionData) => { result: T; changed: boolean };
  }): Promise<{ acquired: false } | { acquired: true; result: T }> {
    const filename = `${params.sessionId}.json`;
    if (!params.sessionId || path.basename(filename) !== filename) {
      return { acquired: false };
    }
    const filePath = sessionsPath(filename, this.pluginRoot);
    const locked = await withFileLock(
      filePath,
      async () => {
        if (this.disposed) return;
        const persisted = fileExists(filePath)
          ? readJsonFile<unknown>(filePath)
          : undefined;
        const draft = isCurrentSessionData(persisted)
          ? persisted
          : ({
              sessionId: params.sessionId,
              current: { intent: {} },
            } satisfies SessionData);
        initializeSkillTurnCount(draft);
        const staged = this.stagedToolData.get(params.sessionId);
        const appliedKeys = new Set<string>();
        if (staged) {
          for (const turn of [draft.current, ...(draft.history ?? [])]) {
            const key = turn.turnKey;
            const data = key && staged.get(key);
            if (!key || !data) continue;
            mergeSessionState(turn, data);
            appliedKeys.add(key);
          }
        }
        const mutation = params.mutate(draft);
        if (mutation.changed || appliedKeys.size) {
          trimCompletedHistory(draft);
          for (const turn of [draft.current, ...(draft.history ?? [])]) {
            for (const call of turn.toolCalls ?? []) {
              call.params = sanitizeToolParamsForReview(call.params) ?? {};
            }
          }
          writeJsonAtomic(filePath, draft, { mode: 0o600 });
          if (staged) {
            for (const key of appliedKeys) staged.delete(key);
            if (!staged.size) this.stagedToolData.delete(params.sessionId);
          }
        }
        this.cacheSession(draft);
        return mutation.result;
      },
      { maxWaitMs: params.maxWaitMs },
    );
    return locked === undefined
      ? { acquired: false }
      : { acquired: true, result: locked };
  }

  async checkpointToolData(
    sessionId: string,
    maxWaitMs = 0,
  ): Promise<CheckpointResult> {
    if (this.disposed) return "failed";
    if (!this.stagedToolData.has(sessionId)) return "persisted";
    try {
      const outcome = await this.mutateSession({
        sessionId,
        maxWaitMs,
        mutate: () => ({ result: true, changed: false }),
      });
      if (!outcome.acquired) return "lock-busy";
      return this.stagedToolData.has(sessionId) ? "failed" : "persisted";
    } catch (error) {
      logger.warn(
        formatErrorDiagnostic("failed to checkpoint session tools", error),
      );
      return "failed";
    }
  }

  /** A read-only replay hint for prompt ownership; preparation rechecks disk under lock. */
  getNativeTurnIdentity(
    sessionId: string,
    agentId: string,
    nativeAdmissionId: string,
  ): PromptTurnIdentity | undefined {
    const filename = `${sessionId}.json`;
    if (!sessionId || path.basename(filename) !== filename) return;
    const filePath = sessionsPath(filename, this.pluginRoot);
    let session = this.getCachedSession(sessionId);
    if (!session && fileExists(filePath)) {
      try {
        const persisted = readJsonFile<unknown>(filePath);
        if (
          isCurrentSessionData(persisted) &&
          persisted.sessionId === sessionId
        )
          session = persisted;
      } catch (error) {
        logger.warn(formatErrorDiagnostic("failed to read native turn", error));
      }
    }
    if (!session) return;
    const identity = findNativeTurn(
      session,
      digestNativeAdmission(sessionId, agentId, nativeAdmissionId),
    );
    return identity === "ambiguous" ? undefined : identity;
  }

  async preparePromptTurn(params: {
    sessionId: string;
    sessionKey?: string;
    agentId: string;
    runId?: string;
    forceNew?: boolean;
    nativeAdmissionId?: string;
    input: string;
    startedAt: string;
    recentTurns?: readonly RecentTurn[];
    assertActive?: () => void;
  }): Promise<PromptTurnPrepareResult> {
    const nativeAdmissionDigest =
      params.nativeAdmissionId === undefined
        ? undefined
        : digestNativeAdmission(
            params.sessionId,
            params.agentId,
            params.nativeAdmissionId,
          );
    const forceNew = params.forceNew || nativeAdmissionDigest !== undefined;
    const requestedRunId = forceNew ? undefined : params.runId?.trim();
    try {
      const outcome =
        await this.mutateSession<PersistedPromptTurnPrepareResult>({
          sessionId: params.sessionId,
          maxWaitMs: 0,
          mutate: (session) => {
            params.assertActive?.();
            const current = session.current;
            if (nativeAdmissionDigest !== undefined) {
              const identity = findNativeTurn(session, nativeAdmissionDigest);
              if (identity === "ambiguous")
                return {
                  result: { status: "ambiguous" as const },
                  changed: false,
                };
              if (identity)
                return {
                  result: { status: "reused" as const, identity },
                  changed: false,
                };
            }
            // Rebuild a lost run association without rotating a newer turn or
            // applying the replayed prompt's transcript to its session state.
            const matchedTurn = requestedRunId
              ? current.turnKey === requestedRunId
                ? current
                : session.history?.find(
                    (turn) => turn.turnKey === requestedRunId,
                  )
              : undefined;
            if (matchedTurn && requestedRunId) {
              return {
                result: {
                  status: "reused" as const,
                  identity: {
                    turnKey: requestedRunId,
                    reused: true,
                    sessionKey: session.sessionKey?.trim() || undefined,
                    ...(matchedTurn.timestamps?.end
                      ? { finalized: true as const }
                      : {}),
                  },
                },
                changed: false,
              };
            }
            // Transcript replies distinguish repeats. Only an exact hook closes a turn.
            const observedReply = Boolean(
              params.recentTurns?.length &&
              observedReplyToCurrentInput(session, params.recentTurns),
            );
            if (observedReply) current.assistantReplyObserved = true;

            const reusableWithoutRunId =
              !forceNew &&
              !requestedRunId &&
              !current.assistantReplyObserved &&
              !current.timestamps?.end &&
              current.turnKey &&
              current.input?.trim() === params.input.trim();
            if (reusableWithoutRunId) {
              return {
                result: {
                  status: "reused" as const,
                  identity: { turnKey: current.turnKey!, reused: true },
                },
                changed: observedReply,
              };
            }

            if (
              current.turnKey ||
              current.input ||
              current.result ||
              current.error ||
              current.toolCalls?.length
            ) {
              (session.history ??= []).push(current);
            }
            const turnKey = requestedRunId || randomUUID();
            const sessionKey = params.sessionKey?.trim();
            if (sessionKey) session.sessionKey = sessionKey;
            session.agentId = params.agentId;
            session.current = {
              turnKey,
              ...(nativeAdmissionDigest !== undefined
                ? { nativeAdmissionDigest }
                : {}),
              input: params.input,
              intent: {},
              timestamps: { start: params.startedAt },
            };
            return {
              result: {
                status: "applied" as const,
                identity: { turnKey, reused: false },
              },
              changed: true,
            };
          },
        });
      return outcome.acquired
        ? outcome.result
        : { status: "retryable-failure" };
    } catch (error) {
      logger.warn(
        formatErrorDiagnostic("failed to prepare prompt turn", error),
      );
      return { status: "retryable-failure" };
    }
  }

  async mergeTurnAndPersist(params: {
    sessionId: string;
    expectedTurnKey: string;
    data: Partial<SessionState>;
    maxWaitMs?: number;
    assertActive?: () => void;
    currentTurnOnly?: boolean;
    bufferToolCalls?: boolean;
  }): Promise<"applied" | "stale" | "retryable-failure"> {
    if (params.bufferToolCalls) {
      return this.stageToolData(
        params.sessionId,
        params.expectedTurnKey,
        params.data,
      );
    }
    try {
      const outcome = await this.mutateSession({
        sessionId: params.sessionId,
        maxWaitMs: params.maxWaitMs,
        mutate: (session) => {
          params.assertActive?.();
          if (
            params.currentTurnOnly &&
            session.current.turnKey !== params.expectedTurnKey
          ) {
            return { result: "stale" as const, changed: false };
          }
          const matches = [session.current, ...(session.history ?? [])].filter(
            (state) => state.turnKey === params.expectedTurnKey,
          );
          if (matches.length !== 1 || matches[0]?.timestamps?.end) {
            return { result: "stale" as const, changed: false };
          }
          mergeSessionState(matches[0], params.data);
          return { result: "applied" as const, changed: true };
        },
      });
      return outcome.acquired ? outcome.result : "retryable-failure";
    } catch (error) {
      logger.warn(formatErrorDiagnostic("failed to merge turn", error));
      return "retryable-failure";
    }
  }

  async finalizeTurnFromAgentEnd(params: {
    sessionId: string;
    expectedTurnKey: string;
    stagedToolFallbacks?: readonly ToolResultFallback[];
    result?: string;
    error?: string;
    endedAt: string;
    maxWaitMs?: number;
  }): Promise<
    | "applied"
    | "became-review-eligible"
    | "already-finalized"
    | "stale"
    | "retryable-failure"
  > {
    try {
      const outcome = await this.mutateSession<
        "applied" | "became-review-eligible" | "already-finalized" | "stale"
      >({
        sessionId: params.sessionId,
        maxWaitMs: params.maxWaitMs,
        mutate: (session) => {
          const matches = [session.current, ...(session.history ?? [])].filter(
            (state) => state.turnKey === params.expectedTurnKey,
          );
          if (matches.length !== 1) {
            return { result: "stale" as const, changed: false };
          }
          const target = matches[0];
          if (target.timestamps?.end) {
            const resultConflict =
              target.result !== undefined &&
              params.result !== undefined &&
              target.result !== params.result;
            const errorConflict =
              target.error !== undefined &&
              params.error !== undefined &&
              target.error !== params.error;
            if (resultConflict || errorConflict) {
              return { result: "stale" as const, changed: false };
            }
          }
          const fallbacks = params.stagedToolFallbacks;
          const addedToolCalls = Boolean(
            fallbacks?.length && appendToolCalls(target, fallbacks),
          );
          if (target.timestamps?.end) {
            let updated = addedToolCalls;
            if (!target.result && params.result) {
              target.result = params.result;
              updated = true;
            }
            if (!target.error && params.error) {
              target.error = params.error;
              updated = true;
            }
            if (recordSkillTurn(session, target)) {
              return {
                result: "became-review-eligible" as const,
                changed: true,
              };
            }
            return {
              result: "already-finalized" as const,
              changed: updated,
            };
          }

          delete target.assistantReplyObserved;
          if (params.result !== undefined) target.result = params.result;
          if (params.error !== undefined) target.error = params.error;
          target.timestamps = {
            ...(target.timestamps ?? {}),
            end: params.endedAt,
          };
          recordSkillTurn(session, target);
          return { result: "applied" as const, changed: true };
        },
      });
      return outcome.acquired ? outcome.result : "retryable-failure";
    } catch (error) {
      logger.warn(
        formatErrorDiagnostic("failed to finalize exact turn", error),
      );
      return "retryable-failure";
    }
  }

  /** Snapshot of retained sessions currently loaded in memory (14-day retention). */
  listRetainedSessions(): SessionData[] {
    return [...this.sessionData.values()].map((session) =>
      structuredClone(session),
    );
  }

  getAgentId(sessionId: string): string | undefined {
    return this.getCachedSession(sessionId)?.agentId;
  }

  resolveCurrentSessionId(params: {
    sessionId?: string;
    sessionKey?: string;
  }): string | undefined {
    const sessionKey = params.sessionKey?.trim();
    if (sessionKey) {
      let bestMatch: { sessionId: string; startMs: number } | undefined;
      for (const [sessionId, session] of this.sessionData.entries()) {
        if (session.sessionKey !== sessionKey) continue;
        if (
          !session.current?.matchedSkills?.length &&
          !session.current?.intent?.result &&
          !session.current?.input
        ) {
          continue;
        }
        const startMs = Date.parse(session.current.timestamps?.start ?? "");
        if (Number.isNaN(startMs)) continue;
        if (!bestMatch || startMs > bestMatch.startMs) {
          bestMatch = { sessionId, startMs };
        }
      }
      if (bestMatch) return bestMatch.sessionId;
    }

    if (params.sessionId) {
      const state = this.getCachedSession(params.sessionId)?.current;
      if (
        this.hasIntentData(params.sessionId) ||
        state?.input ||
        state?.matchedSkills?.length
      ) {
        return params.sessionId;
      }
    }
  }

  getReviewSnapshotForTurn(
    sessionId: string,
    turnKey: string,
  ): ReviewSnapshot | undefined {
    const session = this.getCachedSession(sessionId);
    if (!session) return;
    initializeSkillTurnCount(session);
    const ordered = [...(session.history ?? []), session.current];
    const matches = ordered
      .map((state, index) => ({ state, index }))
      .filter(({ state }) => state.turnKey === turnKey);
    if (matches.length !== 1) return;
    const { state: target, index: targetIndex } = matches[0];
    const eventId = resolveTurnEventId(sessionId, target);
    if (!target.timestamps?.end || !eventId || !target.skillTurnNumber) return;
    const previous = ordered
      .slice(0, targetIndex)
      .filter(
        (state) =>
          state.input ||
          state.matchedSkills?.length ||
          state.intent?.result ||
          state.skillsUsed?.length,
      );
    return {
      sessionId,
      sessionKey: session.sessionKey,
      agentId: session.agentId,
      eventId,
      turnNumber: target.skillTurnNumber,
      current: createReviewState(target),
      recent: previous
        .slice(-9)
        .map((state) => createReviewState(state, { preserveFullResult: true })),
    };
  }

  cleanup(sessionId: string, options: { deleteFile: boolean }): void {
    if (!options.deleteFile && this.stagedToolData.has(sessionId)) return;
    this.sessionData.delete(sessionId);
    this.stagedToolData.delete(sessionId);
    if (!options.deleteFile) return;

    const filename = `${sessionId}.json`;
    if (path.basename(filename) !== filename) {
      logger.warn(
        `refusing to delete invalid session file path ${JSON.stringify({ reason: "invalid-session-path" })}`,
      );
      return;
    }

    const filePath = sessionsPath(filename, this.pluginRoot);
    try {
      fs.rmSync(filePath, { force: true });
    } catch (err) {
      logger.warn(formatErrorDiagnostic("failed to delete session file", err));
    }
  }

  cleanupExpired(nowMs = Date.now()): number {
    const sessionsDir = sessionsDirPath(this.pluginRoot);
    const cutoffMs = nowMs - SESSION_RETENTION_MS;
    let deletedCount = 0;

    if (fileExists(sessionsDir)) {
      try {
        for (const entry of fs.readdirSync(sessionsDir, {
          withFileTypes: true,
        })) {
          if (!entry.isFile() || !entry.name.endsWith(".json")) {
            continue;
          }

          const filePath = path.join(sessionsDir, entry.name);
          const sessionId = entry.name.slice(0, -".json".length);
          if (this.stagedToolData.has(sessionId)) continue;
          try {
            if (fs.statSync(filePath).mtimeMs >= cutoffMs) continue;

            this.sessionData.delete(sessionId);
            fs.rmSync(filePath, { force: true });
            deletedCount += 1;
          } catch (err) {
            logger.warn(
              formatErrorDiagnostic(
                "failed to delete expired session file",
                err,
              ),
            );
          }
        }
      } catch (err) {
        logger.warn(
          formatErrorDiagnostic("failed to scan expired session files", err),
        );
      }
    }

    return deletedCount;
  }
}

type LegacyPublicMutation = Extract<
  keyof SessionTracker,
  "record" | "rotate" | "write"
>;
const legacyMutationsArePrivate: [LegacyPublicMutation] extends [never]
  ? true
  : false = true;
void legacyMutationsArePrivate;
