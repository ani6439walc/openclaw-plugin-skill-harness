import {
  isAgentLifecycleYieldedWaiting,
  resolveAgentRunLifecycleTerminalFacts,
} from "openclaw/plugin-sdk/agent-lifecycle";
import type { ResolvedSkillHarnessPluginConfig } from "../types.js";
import { logger } from "../api.js";
import {
  formatErrorDiagnostic,
  safeErrorClassification,
} from "../error-diagnostics.js";
import { SessionTracker } from "../session/index.js";
import { StatsAggregator } from "../stats/index.js";
import { IntentReviewLogWriter } from "../review/log-writer.js";
import { isRelationReviewDue } from "../review/triggers.js";
import type { getReviewModelRef } from "../review/subagent.js";
import type { ReviewSnapshot } from "../review/types.js";
import {
  createIntentReviewScheduler,
  isReviewSessionActive,
  resolveReviewSessionKey,
} from "../review/scheduler.js";
import { createBackgroundRunner } from "../subagent-runtime.js";
import { listAvailableSkills } from "../skills/index.js";
import { resolveSkillRoots } from "../skills/roots.js";
import { packageRoot } from "../file-utils.js";
import { prepareRelationReviewContext } from "../review/relations.js";
import type {
  RelationReviewContext,
  RelationPreparationSummary,
} from "../review/relations.js";
import type {
  AgentLifecycleEvent,
  AttemptContext,
  HookDeps,
  PluginHookAgentContext,
  PluginHookAgentEndEvent,
} from "./types.js";
import {
  normalizeTurnAssociationKey,
  TurnAssociationRegistry,
  type TurnAssociation,
} from "./turn-associations.js";
import { ToolFallbackRegistry } from "./tool-fallback-registry.js";
import { resolveToolResultText } from "./tool-tracking.js";

import { PromptExecutions } from "./prompt-executions.js";

import {
  type ObservedAttempt,
  type PendingNativeRun,
  maxPendingCallbacksPerRun,
  getPendingEffectiveSessionKey,
  evictUnverifiedKey,
} from "./pending-native-run.js";
import type { createTurnResolver } from "./resolve-associated-turn.js";
import type { createToolLifecycle } from "./tool-lifecycle.js";

type TurnFinalizationPhase = "finalize" | "stats" | "review-preparation";
type TurnFinalizationPhaseObserver = (phase: TurnFinalizationPhase) => void;

function attemptKey(association: TurnAssociation): string {
  return `${association.sessionId}\0${association.turnKey}`;
}

function attemptSlotKey(
  ctx: Pick<AttemptContext, "sessionId" | "sessionKey">,
): string {
  const sessionKey = normalizeTurnAssociationKey(ctx.sessionKey);
  if (sessionKey) return `key:${sessionKey}`;
  const sessionId = normalizeTurnAssociationKey(ctx.sessionId);
  if (sessionId) return `id:${sessionId}`;
  return "run-only";
}

function attemptIdentityTier(
  attempt: ObservedAttempt,
  association: TurnAssociation,
): 0 | 1 | 2 {
  const sessionId = normalizeTurnAssociationKey(attempt.ctx.sessionId);
  const sessionKey = normalizeTurnAssociationKey(attempt.ctx.sessionKey);
  if (
    (sessionId && sessionId !== association.sessionId) ||
    (sessionKey &&
      sessionKey !== association.sessionKey &&
      sessionKey !== association.sessionId)
  )
    return 0;
  return sessionId || sessionKey ? 2 : 1;
}

function selectBestAttempt(
  candidates: Iterable<ObservedAttempt> | undefined,
  association: TurnAssociation,
): ObservedAttempt | undefined {
  let best: ObservedAttempt | undefined;
  let bestTier = 0;
  for (const attempt of candidates ?? []) {
    const tier = attemptIdentityTier(attempt, association);
    if (
      tier > bestTier ||
      (tier === bestTier && best && attempt.sequence > best.sequence)
    ) {
      best = attempt;
      bestTier = tier;
    }
  }
  return best;
}

function extractTerminalReplyText(reply: unknown): string | undefined {
  if (
    !reply ||
    typeof reply !== "object" ||
    !("disposition" in reply) ||
    reply.disposition !== "visible" ||
    !("text" in reply) ||
    typeof reply.text !== "string"
  )
    return;
  return reply.text.trim() || undefined;
}

export function createTurnFinalization({
  deps,
  tracker,
  statsAggregator,
  turnAssociations,
  resolveAssociatedTurn,
  toolFallbacks,
  tools,
  promptExecutions,
  pendingNativeRuns,
}: {
  deps: HookDeps;
  tracker: SessionTracker;
  statsAggregator: StatsAggregator;
  turnAssociations: TurnAssociationRegistry;
  resolveAssociatedTurn: ReturnType<typeof createTurnResolver>;
  toolFallbacks: ToolFallbackRegistry;
  tools: ReturnType<typeof createToolLifecycle>;
  promptExecutions: PromptExecutions<string | undefined>;
  pendingNativeRuns: Map<string, PendingNativeRun>;
}) {
  const { api, config } = deps;
  const { flushToolFallbacks, resolveStagedEntries, rememberFlushedToolCall } =
    tools;
  const loadReviewSubagent =
    deps.loadReviewSubagent ?? (() => import("../review/subagent.js"));
  const reviewer: NonNullable<HookDeps["reviewer"]> =
    deps.reviewer ??
    (async (params) => {
      if (params.abortSignal?.aborted) return;
      const { runReviewSubagent } = await loadReviewSubagent();
      if (params.abortSignal?.aborted) return;
      return runReviewSubagent(params);
    });
  const reviewLogWriter: NonNullable<HookDeps["reviewLogWriter"]> =
    deps.reviewLogWriter ??
    new IntentReviewLogWriter(deps.dataRoot ?? packageRoot);
  const bundledSkillsDir = deps.bundledSkillsDir;
  const getNativeBundledSkillsDir = deps.getNativeBundledSkillsDir;
  const sharedRoots = () => deps.getSharedRoots?.() ?? [];
  const observedAttempts = new Map<string, Map<string, ObservedAttempt>>();
  const maxObservedAttempts = 4096;
  let nextObservedAttemptSeq = 0;
  const reviewScheduler =
    deps.reviewScheduler ??
    createIntentReviewScheduler({
      signal: api.lifecycle?.signal,
      runInBackgroundContext: createBackgroundRunner(api.lifecycle),
      isSystemActive: (candidate) =>
        isReviewSessionActive(turnAssociations, candidate),
    });

  reviewScheduler.setRunner(async (candidate, abortSignal) => {
    const getNeighborOffset = reviewLogWriter.inspectionOffsetsForEvent(
      candidate.snapshot.eventId,
    );
    if (!getNeighborOffset) return;
    let relationContext: RelationReviewContext | undefined;
    let relationPreparation: RelationPreparationSummary = {
      status: "skipped",
      reason: "no-data-root",
      requestedSeeds: 0,
      capturedSeeds: 0,
      capturedExtras: 0,
      existingNeighborAttempts: 0,
      discoveryAttempts: 0,
      skippedCaptureCount: 0,
    };
    if (deps.dataRoot) {
      const seedNames = [
        ...new Set([
          ...(candidate.snapshot.current.matchedSkills ?? []),
          ...(candidate.snapshot.current.skillsUsed ?? []).map(
            (skill) => skill.name,
          ),
        ]),
      ];
      try {
        const resolvedNativeBundledSkillsDir =
          await getNativeBundledSkillsDir?.();
        const knownRoots =
          typeof api.runtime?.agent?.resolveAgentWorkspaceDir === "function"
            ? resolveSkillRoots({
                api,
                agentId: candidate.agentId,
                bundledSkillsDir,
                nativeBundledSkillsDir: resolvedNativeBundledSkillsDir,
                sharedRoots: sharedRoots(),
              })
            : undefined;
        relationContext = await prepareRelationReviewContext({
          dataRoot: deps.dataRoot,
          seedNames,
          knownRoots,
          getVisibleSkills: async () =>
            (deps.reviewSkillResolver ?? listAvailableSkills)({
              api,
              agentId: candidate.agentId,
              bundledSkillsDir,
              nativeBundledSkillsDir: resolvedNativeBundledSkillsDir,
              sharedRoots: sharedRoots(),
              usageStats: {},
              cacheTtlMs: 0,
            }),
          getNeighborOffset,
          onPreparation: (summary) => {
            relationPreparation = summary;
          },
          signal: abortSignal,
        });
      } catch {
        if (abortSignal.aborted) return;
        relationPreparation = {
          ...relationPreparation,
          status: "skipped",
          reason: "preparation-failed",
          requestedSeeds: seedNames.length,
        };
        logger.warn(
          `review relation evidence unavailable ${JSON.stringify({
            reason: "preparation-failed",
          })}`,
        );
      }
    }
    abortSignal.throwIfAborted();
    const source = {
      sessionId: candidate.snapshot.sessionId,
      sessionKey: candidate.snapshot.sessionKey,
      agentId: candidate.snapshot.agentId,
      turnStart: candidate.snapshot.current.timestamps!.start!,
    };
    if (!relationContext) {
      await reviewLogWriter.record(candidate.snapshot.eventId, source, [], {
        outcome: "skipped",
        relationPreparation,
        relationSearchCount: 0,
      });
      return;
    }
    const reviewResult = await reviewer({
      reviewToolRegistry: deps.reviewToolRegistry,
      api,
      config: candidate.resolvedConfig,
      agentId: candidate.agentId,
      relationContext,
      sessionKey: resolveReviewSessionKey(candidate),
      messageProvider: candidate.ctx.messageProvider,
      modelRef: candidate.modelRef,
      snapshot: candidate.snapshot,
      abortSignal,
    });
    if (
      !reviewResult ||
      (abortSignal.aborted && !reviewResult.changedRelationCount)
    )
      return;
    await reviewLogWriter.record(
      candidate.snapshot.eventId,
      source,
      reviewResult.findings,
      {
        outcome: reviewResult.outcome,
        ...(reviewResult.changedRelationCount !== undefined
          ? { changedRelationCount: reviewResult.changedRelationCount }
          : {}),
        ...(reviewResult.relationBatchId
          ? { relationBatchId: reviewResult.relationBatchId }
          : {}),
        ...(reviewResult.relationOutcome
          ? { relationOutcome: reviewResult.relationOutcome }
          : {}),
        validationErrors: reviewResult.validationErrors,
        noFindingReasonCounts: reviewResult.noFindingReasonCounts,
        schemaRejectionReasonCounts: reviewResult.schemaRejectionReasonCounts,
        relationPreparation:
          relationContext?.preparation ?? relationPreparation,
        relationReview: reviewResult.relationReview,
        relationSearchCount: reviewResult.relationSearchCount,
        relationInspectionCursor: relationContext?.inspectionCursor,
      },
    );
  });

  function extractAgentEndPayload(params: {
    messages?: unknown[];
    error?: string;
  }): { result?: string; error?: string } {
    const lastAssistantMessage = (params.messages ?? [])
      .slice()
      .reverse()
      .find(
        (message): message is { role: "assistant"; content?: unknown } =>
          typeof message === "object" &&
          message !== null &&
          (message as { role?: unknown }).role === "assistant",
      );
    const assistantObj = lastAssistantMessage as
      Record<string, unknown> | undefined;
    const content = lastAssistantMessage?.content;
    const result =
      typeof content === "string"
        ? content.trim()
        : content !== undefined
          ? resolveToolResultText({ content })
          : typeof assistantObj?.text === "string"
            ? assistantObj.text.trim()
            : undefined;

    return {
      result: result || undefined,
      error: params.error,
    };
  }

  async function recordFinalizedTurnStats(
    association: TurnAssociation,
    observePhase?: TurnFinalizationPhaseObserver,
  ) {
    const { sessionId, turnKey } = association;
    const state = tracker.getTurnState(sessionId, turnKey);
    if (!state) return;

    observePhase?.("stats");
    await statsAggregator.record(sessionId, state);
  }

  function enqueueReviewRun(params: {
    ctx: PluginHookAgentContext;
    resolvedConfig: ResolvedSkillHarnessPluginConfig;
    agentId: string;
    modelRef: NonNullable<ReturnType<typeof getReviewModelRef>>;
    snapshot: ReviewSnapshot;
  }): boolean {
    try {
      return reviewScheduler.schedule({
        agentId: params.agentId,
        sessionKey:
          params.ctx.sessionKey?.trim() ||
          params.snapshot.sessionKey?.trim() ||
          undefined,
        ctx: params.ctx,
        resolvedConfig: params.resolvedConfig,
        modelRef: params.modelRef,
        snapshot: params.snapshot,
      });
    } catch (error) {
      logger.warn(
        formatErrorDiagnostic("failed to enqueue Intent Review", error),
      );
      return false;
    }
  }

  async function finalizeTrackedTurn(
    association: TurnAssociation,
    ctx: AttemptContext,
    observePhase?: TurnFinalizationPhaseObserver,
  ): Promise<void> {
    await recordFinalizedTurnStats(association, observePhase);

    observePhase?.("review-preparation");
    const resolvedConfig = config();
    const reviewConfig = resolvedConfig.review;
    if (!reviewConfig.enabled) return;

    const snapshot = tracker.getReviewSnapshotForTurn(
      association.sessionId,
      association.turnKey,
    );
    if (
      !snapshot ||
      !isRelationReviewDue(
        snapshot.turnNumber,
        reviewConfig.triggers.relationHealthCheck.everyTurns,
      )
    )
      return;
    try {
      const isReviewPreparationActive = () => {
        if (api.lifecycle?.signal?.aborted || reviewScheduler.isDisposed?.())
          return false;
        return (
          tracker.getReviewSnapshotForTurn(
            association.sessionId,
            association.turnKey,
          )?.eventId === snapshot.eventId
        );
      };
      if (!isReviewPreparationActive()) return;
      const { getReviewModelRef } = await loadReviewSubagent();
      if (!isReviewPreparationActive()) return;

      const agentId = ctx.agentId ?? snapshot.agentId ?? "main";
      const modelRef = getReviewModelRef(api, agentId, resolvedConfig, {
        modelProviderId: ctx.modelProviderId,
        modelId: ctx.modelId,
      });
      if (!modelRef) return;
      enqueueReviewRun({
        ctx,
        resolvedConfig,
        agentId,
        modelRef,
        snapshot,
      });
    } catch (error) {
      logger.warn(
        `failed to prepare Intent Review ${JSON.stringify(safeErrorClassification(error))}`,
      );
    }
  }

  async function onAgentEnd(
    event: PluginHookAgentEndEvent,
    ctx: PluginHookAgentContext,
  ): Promise<void> {
    const eventRunId = normalizeTurnAssociationKey(event.runId);
    const contextRunId = normalizeTurnAssociationKey(ctx.runId);
    if (eventRunId && contextRunId && eventRunId !== contextRunId) return;
    const runId = eventRunId ?? contextRunId;
    const sessionId = normalizeTurnAssociationKey(ctx.sessionId);
    const sessionKey = normalizeTurnAssociationKey(ctx.sessionKey);

    const association = resolveAssociatedTurn({
      eventRunId: runId,
      sessionId,
      sessionKey,
    });
    const pending =
      !association && runId ? pendingNativeRuns.get(runId) : undefined;
    if (
      !association &&
      (!pending ||
        (sessionId && pending.sessionId && sessionId !== pending.sessionId))
    )
      return;

    const attempt: ObservedAttempt = {
      ...extractAgentEndPayload({
        messages: event.messages,
        error: event.error,
      }),
      sequence: ++nextObservedAttemptSeq,
      success: event.success,
      ctx: {
        agentId: ctx.agentId,
        sessionId: ctx.sessionId,
        sessionKey: ctx.sessionKey,
        runId: ctx.runId,
        messageProvider: ctx.messageProvider,
        modelProviderId: ctx.modelProviderId,
        modelId: ctx.modelId,
      },
    };
    if (association) {
      rememberObservedAttempt(association, attempt);
      await flushToolFallbacks(association, ctx.agentId);
    } else if (pending) {
      const slot = sessionKey ? `key:${sessionKey}` : "";
      const attempts = pending.attempts;
      const previous = attempts.get(slot);
      if (
        !slot &&
        !sessionId &&
        normalizeTurnAssociationKey(previous?.ctx.sessionId)
      )
        return;
      if (!previous && attempts.size >= maxPendingCallbacksPerRun) {
        const effectiveKey = getPendingEffectiveSessionKey(pending);
        const verifiedKey = Boolean(sessionKey && sessionKey === effectiveKey);
        const verifiedIdOnly = Boolean(
          !sessionKey && sessionId && sessionId === pending.sessionId,
        );
        if (
          (!verifiedKey && !verifiedIdOnly) ||
          !evictUnverifiedKey(
            attempts,
            effectiveKey ? `key:${effectiveKey}` : undefined,
          )
        )
          return;
      }
      attempts.set(slot, attempt);
    }
  }

  function rememberObservedAttempt(
    association: TurnAssociation,
    attempt: ObservedAttempt,
  ): void {
    const tier = attemptIdentityTier(attempt, association);
    if (tier === 0) return;
    const key = attemptKey(association);
    const attempts =
      observedAttempts.get(key) ?? new Map<string, ObservedAttempt>();
    const slot = attemptSlotKey(attempt.ctx);
    const previous = attempts.get(slot);
    if (previous && previous.sequence >= attempt.sequence) return;
    if (!previous && attempts.size >= maxPendingCallbacksPerRun) {
      // Evict incompatible provisional keys before displacing a run-only fallback.
      for (const [candidateSlot, candidate] of attempts) {
        if (attemptIdentityTier(candidate, association) === 0) {
          attempts.delete(candidateSlot);
          break;
        }
      }
      if (attempts.size >= maxPendingCallbacksPerRun && tier === 2)
        attempts.delete("run-only");
      if (attempts.size >= maxPendingCallbacksPerRun) return;
    }
    attempts.set(slot, attempt);
    observedAttempts.delete(key);
    observedAttempts.set(key, attempts);
    if (observedAttempts.size > maxObservedAttempts) {
      const oldest = observedAttempts.keys().next().value;
      if (oldest !== undefined) observedAttempts.delete(oldest);
    }
  }

  function getObservedAttempt(
    association: TurnAssociation,
  ): ObservedAttempt | undefined {
    return selectBestAttempt(
      observedAttempts.get(attemptKey(association))?.values(),
      association,
    );
  }

  function promotePendingAttempts(
    pending: PendingNativeRun,
    association: TurnAssociation,
  ): void {
    for (const attempt of pending.attempts.values())
      rememberObservedAttempt(association, attempt);
  }

  async function onAgentLifecycleEvent(
    event: AgentLifecycleEvent,
  ): Promise<void> {
    const data = event.data;
    const phase = data?.phase;
    if (
      event.stream !== "lifecycle" ||
      (phase !== "end" && phase !== "error") ||
      data.executionSettled !== true ||
      isAgentLifecycleYieldedWaiting(data) ||
      typeof event.runId !== "string" ||
      !event.runId.trim()
    )
      return;

    const runId = event.runId.trim();
    const eventSessionId = normalizeTurnAssociationKey(event.sessionId);
    const eventSessionKey = normalizeTurnAssociationKey(event.sessionKey);
    const pending = pendingNativeRuns.get(runId);

    const association = resolveAssociatedTurn({
      eventRunId: runId,
      sessionId: eventSessionId,
      sessionKey: eventSessionKey,
    });
    if (!association) {
      if (pending) {
        if (
          (!eventSessionId && !eventSessionKey) ||
          (eventSessionId &&
            pending.sessionId &&
            eventSessionId !== pending.sessionId)
        )
          return;
        const slot = eventSessionKey ?? "";
        const settlements = pending.settlements;
        if (
          !settlements.has(slot) &&
          settlements.size >= maxPendingCallbacksPerRun
        ) {
          const effectiveKey = getPendingEffectiveSessionKey(pending);
          const verifiedKey = Boolean(
            eventSessionKey && eventSessionKey === effectiveKey,
          );
          const verifiedIdOnly = Boolean(
            !eventSessionKey &&
            eventSessionId &&
            eventSessionId === pending.sessionId,
          );
          if (
            (!verifiedKey && !verifiedIdOnly) ||
            !evictUnverifiedKey(settlements, effectiveKey)
          )
            return;
        }
        settlements.set(slot, {
          ...event,
          sessionId: eventSessionId,
          sessionKey: eventSessionKey,
        });
      } else {
        turnAssociations.markRunSettled(runId, event);
      }
      return;
    }

    if (pending) promotePendingAttempts(pending, association);
    const key = attemptKey(association);
    const observed = getObservedAttempt(association);
    const facts = resolveAgentRunLifecycleTerminalFacts({ phase, data });
    const result =
      facts.status === "ok"
        ? (observed?.success !== false ? observed?.result : undefined) ||
          extractTerminalReplyText(data.terminalReply)
        : observed?.result;
    const error =
      facts.status === "ok"
        ? undefined
        : (typeof data.error === "string" ? data.error.trim() : "") ||
          observed?.error ||
          facts.stopReason ||
          facts.reason;
    const endedAt =
      typeof data.endedAt === "number" && Number.isFinite(data.endedAt)
        ? data.endedAt
        : Number.isFinite(event.ts)
          ? event.ts
          : Date.now();
    const endedAtIso = new Date(endedAt);
    const ctx: AttemptContext = {
      ...observed?.ctx,
      agentId:
        observed?.ctx.agentId ?? tracker.getAgentId(association.sessionId),
      sessionId: association.sessionId,
      sessionKey:
        event.sessionKey?.trim() ||
        observed?.ctx.sessionKey ||
        association.sessionKey,
      runId: event.runId.trim(),
    };

    const startedAt = Date.now();
    let finalizationPhase: TurnFinalizationPhase = "finalize";
    let phaseStartedAt = startedAt;
    let slow = false;
    let outcome: "completed" | "skipped" | "failed" = "completed";
    const observePhase: TurnFinalizationPhaseObserver = (next) => {
      finalizationPhase = next;
      phaseStartedAt = Date.now();
    };
    const diagnostic = () => ({
      hook: "agent_lifecycle",
      phase: finalizationPhase,
      elapsedMs: Date.now() - startedAt,
      phaseElapsedMs: Date.now() - phaseStartedAt,
    });
    // Observe slow finalization without cancelling or racing durable work.
    const slowTimer = setTimeout(() => {
      slow = true;
      logger.warn(`agent_lifecycle slow ${JSON.stringify(diagnostic())}`);
    }, 25_000);
    slowTimer.unref?.();
    try {
      const stagedEntries = await resolveStagedEntries(
        association,
        ctx.agentId,
      );
      const stagedToolFallbacks = stagedEntries.map(
        ([, { fallback, skillUsed }]) =>
          skillUsed ? { ...fallback, skillUsed } : fallback,
      );
      const finalized = await tracker.finalizeTurnFromAgentEnd({
        sessionId: association.sessionId,
        expectedTurnKey: association.turnKey,
        stagedToolFallbacks,
        result,
        error,
        endedAt: Number.isNaN(endedAtIso.getTime())
          ? new Date().toISOString()
          : endedAtIso.toISOString(),
      });
      if (
        finalized !== "applied" &&
        finalized !== "already-finalized" &&
        finalized !== "became-review-eligible"
      ) {
        outcome = "skipped";
        return;
      }
      promptExecutions.finalizeAssociation(association);
      turnAssociations.markAssociationTerminal(association);
      toolFallbacks.markAssociationTerminal(association);
      observedAttempts.delete(key);
      if (finalized === "already-finalized") {
        if (stagedEntries.length > 0) {
          const durableTurn = tracker.getTurnState(
            association.sessionId,
            association.turnKey,
          );
          const fallbacksAreDurable = stagedEntries.every(([, staged]) =>
            durableTurn?.toolCalls?.some(
              (call) => call.toolCallId === staged.fallback.toolCallId,
            ),
          );
          if (fallbacksAreDurable) {
            for (const [toolCallId] of stagedEntries) {
              rememberFlushedToolCall(toolCallId, association.sessionId);
            }
          }
        }
        return;
      }
      for (const [toolCallId] of stagedEntries) {
        rememberFlushedToolCall(toolCallId, association.sessionId);
      }
      await finalizeTrackedTurn(association, ctx, observePhase);
    } catch (error) {
      outcome = "failed";
      logger.warn(
        `agent_lifecycle failed ${JSON.stringify({ ...diagnostic(), ...safeErrorClassification(error) })}`,
      );
      throw error;
    } finally {
      clearTimeout(slowTimer);
      if (slow) {
        logger.info(
          `agent_lifecycle settled after slow warning ${JSON.stringify({ ...diagnostic(), outcome })}`,
        );
      }
    }
  }

  function removeSession(sessionId: string): void {
    for (const key of observedAttempts.keys()) {
      if (key.startsWith(`${sessionId}\0`)) observedAttempts.delete(key);
    }
  }

  return {
    onAgentEnd,
    onAgentLifecycleEvent,
    reviewScheduler,
    promotePendingAttempts,
    removeSession,
  };
}
