import { safeErrorClassification } from "../error-diagnostics.js";
import { emitAgentEvent as emitHostAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";
import { logger } from "../api.js";
import type { DecisionFallbackReason } from "../classification/selection-runtime.js";
import { roundToDecimals } from "../normalize.js";
import type { PluginHookAgentContext } from "./types.js";

const SKILL_HARNESS_EVENT_STREAM = "plugin:skill-harness";
const SKILL_HARNESS_EVENT_KIND = "skill-harness.pipeline";

export type PipelinePhase =
  "pipeline" | "decision" | "name-match" | "search" | "rerank";

export type PipelineState = "started" | "completed" | "failed" | "skipped";

export type SkillCandidatePoolFallbackReason =
  | "name-channel-unavailable"
  | "retrieval-timeout"
  | "retrieval-unavailable"
  | "empty-pool";

export type PipelineMetadata = {
  relationDecisions?: import("../skills/related.js").RelationDecision[];
  relatedCandidates?: string[];
  basis?: string;
  keywords?: string[];
  changed?: boolean;
  reason?: string | string[];
  decision?: "allow" | "skip" | "fallback";
  decisionReason?:
    | "below_threshold"
    | "below_min_chars"
    | "below_min_trigger_chars"
    | DecisionFallbackReason;
  probability?: number;
  threshold?: number;
  confidence?: number;
  result?: string | string[];
  error?: string;
  durationMs?: number;
  nameCandidates?: number;
  retrievalCandidates?: number;
  candidateCount?: number;
  injectedCount?: number;
  selectedSkills?: string[];
  injectedSkills?: string[];
  fallbackReason?: SkillCandidatePoolFallbackReason;
  collectionHits?: Partial<Record<"meta" | "body" | "references", number>>;
  injectedCollections?: Partial<Record<"meta" | "body" | "references", number>>;
  explain?: string;
  status?:
    "completed" | "disabled" | "unavailable" | "timeout" | "error" | "skipped";
  minCandidateScore?: number;
  matches?: { name: string; score: number }[];
  hits?: { id: string; semanticScore: number | null }[];
};

function validatedProbability(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1
    ? value
    : undefined;
}

function cleanPipelineEventData(
  data: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(data).filter(
      ([key, value]) =>
        value !== undefined &&
        !(
          key === "reason" &&
          ((typeof value === "string" && value.trim() === "") ||
            (Array.isArray(value) && value.length === 0))
        ),
    ),
  );
}

export function emitPipelineEvent(
  ctx: Pick<PluginHookAgentContext, "runId" | "sessionId" | "hookInvocation">,
  sessionKey: string | undefined,
  phase: PipelinePhase,
  state: PipelineState,
  metadata: PipelineMetadata = {},
): void {
  try {
    ctx.hookInvocation?.assertActive();
  } catch {
    return;
  }
  const runId =
    ctx.runId?.trim() || sessionKey?.trim() || ctx.sessionId?.trim();
  if (!runId) {
    return;
  }

  const confidence =
    typeof metadata.confidence === "number" &&
    !Number.isNaN(metadata.confidence)
      ? roundToDecimals(metadata.confidence, 2)
      : undefined;

  try {
    const rawData: Record<string, unknown> = {
      kind: SKILL_HARNESS_EVENT_KIND,
      phase,
      state,
      sessionKey,
      ...metadata,
      probability: validatedProbability(metadata.probability),
      threshold: validatedProbability(metadata.threshold),
    };
    if (confidence !== undefined) {
      rawData.confidence = confidence;
    } else if ("confidence" in metadata) {
      delete rawData.confidence;
    }

    const emitted = emitHostAgentEvent({
      runId,
      sessionKey,
      stream: SKILL_HARNESS_EVENT_STREAM,
      data: cleanPipelineEventData(rawData),
    });
    void Promise.resolve(emitted).catch(() => {});
  } catch (err) {
    logger.warn(
      `failed to emit skill-harness pipeline event ${JSON.stringify({ phase, state, ...safeErrorClassification(err) })}`,
    );
  }
}
