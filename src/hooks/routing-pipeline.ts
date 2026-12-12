import { hasHostDecisionModel } from "../classification/selection-runtime.js";
import type { RelationDecision } from "../skills/related.js";
import {
  expandRelatedCandidates,
  collectRelationEvidence,
} from "../skills/related.js";
import { createRelationGraphResolver } from "../skills/relation-graph.js";
import { canonicalIdentity, roundToDecimals } from "../normalize.js";
import type {
  InputSkillDiscovery,
  SkillCollectionKind,
} from "../session/index.js";
import type { RecentTurn, ResolvedSkillHarnessPluginConfig } from "../types.js";
import { logger } from "../api.js";
import { evaluateRoutingDecisionGate } from "../classification/routing-decision-gate.js";
import { formatErrorDiagnostic } from "../error-diagnostics.js";
import { SessionTracker } from "../session/index.js";
import {
  extractLatestUserMessage,
  limitConversationTurns,
  extractRecentTurns,
} from "../classification/index.js";
import {
  isAllowedChatType,
  isEligibleInteractiveSession,
  shouldSkipIntentAnalysis,
} from "../session/index.js";
import {
  runJevUnifiedRouting,
  buildRoutingContext,
} from "../classification/index.js";
import { scanAvailableSkills } from "../skills/index.js";
import type { AvailableSkill } from "../skills/types.js";
import type { SkillQmdSearchHit } from "../qmd/skill-index.js";
import { fuseNameAndQmdRrf, searchSkillIndex } from "../skills/search.js";
import {
  matchAvailableSkillNamesWithTokens,
  type SkillNameCandidate,
} from "../skills/name-index.js";
import {
  buildSkillCandidateSuperset,
  skillDiscoveryAttribution,
  qmdCollections,
} from "../skills/candidate-pool.js";
import {
  emitPipelineEvent,
  type SkillCandidatePoolFallbackReason,
} from "./pipeline-events.js";
import type {
  HookDeps,
  PluginHookAgentContext,
  PluginHookBeforePromptBuildEvent,
} from "./types.js";
import {
  type SessionKeyVersion,
  type TurnAssociation,
} from "./turn-associations.js";

import {
  PromptExecutions,
  type PromptRequestOwner,
} from "./prompt-executions.js";
import { sanitizePromptInput } from "../classification/conversation-turns.js";
import { promptRoutingBudgetMs, withPromptDeadline } from "./prompt-budget.js";

function eventError(error: unknown): string {
  const message = error instanceof Error ? error.message : "Unknown error";
  return message
    .replace(/(bearer\s+)\S+/giu, "$1[redacted]")
    .replace(
      /(api[_-]?key|token|secret|password)\s*[:=]\s*\S+/giu,
      "$1=[redacted]",
    )
    .slice(0, 240);
}

export interface PromptBuildIdentity extends SessionKeyVersion {
  effectiveAgentId: string;
  resolvedSessionKey?: string;
  association?: TurnAssociation;
  request?: PromptRequestOwner<string | undefined>;
}

export function createRoutingPipeline({
  deps,
  tracker,
  promptExecutions,
  prepareTrackingTurn,
}: {
  deps: HookDeps;
  tracker: SessionTracker;
  promptExecutions: PromptExecutions<string | undefined>;
  prepareTrackingTurn: (params: {
    ctx: PluginHookAgentContext;
    routing: PromptBuildIdentity;
    latestUserMessage: string;
    recentTurns?: readonly RecentTurn[];
  }) => Promise<TurnAssociation | undefined>;
}) {
  const { api, config } = deps;
  const bundledSkillsDir = deps.bundledSkillsDir;
  const getNativeBundledSkillsDir = deps.getNativeBundledSkillsDir;
  const sharedRoots = () => deps.getSharedRoots?.() ?? [];
  const effectiveRoutingSelector = deps.routingSelector ?? runJevUnifiedRouting;
  const qmdSkillIndex = deps.qmdSkillIndex;

  function isPromptBuildChatAllowed(
    ctx: PluginHookAgentContext,
    resolvedSessionKey?: string,
  ): boolean {
    return isAllowedChatType(config(), {
      ...ctx,
      sessionKey: resolvedSessionKey ?? ctx.sessionKey,
      mainKey: api.config.session?.mainKey,
    });
  }

  function buildConversationContext(
    event: PluginHookBeforePromptBuildEvent,
    _ctx: PluginHookAgentContext,
    refreshedConfig: ResolvedSkillHarnessPluginConfig,
  ): {
    latestUserMessage: string;
    conversation: ReturnType<typeof limitConversationTurns>;
  } {
    const latestUserMessage =
      typeof event.currentUserMessage === "string"
        ? event.currentUserMessage.includes("<openclaw_turn_context")
          ? sanitizePromptInput(event.currentUserMessage)
          : event.currentUserMessage.trim()
        : extractLatestUserMessage(event.messages, event.prompt);
    const conversation = limitConversationTurns(
      extractRecentTurns(event.messages),
      refreshedConfig.routing.queryMode,
      refreshedConfig.routing.contextWindow,
    );

    return { latestUserMessage, conversation };
  }

  async function recordPromptBuildSession(params: {
    association?: TurnAssociation;
    latestUserMessage: string;
    matchedSkills?: readonly AvailableSkill[];
    inputSkillDiscovery?: InputSkillDiscovery;
    confidence: number;
    assertActive: () => void;
  }): Promise<void> {
    params.assertActive();
    if (!params.association) return;
    const result = await tracker.mergeTurnAndPersist({
      assertActive: params.assertActive,
      currentTurnOnly: true,
      sessionId: params.association.sessionId,
      expectedTurnKey: params.association.turnKey,
      maxWaitMs: 0,
      data: {
        input: params.latestUserMessage,
        matchedSkills: params.matchedSkills?.map((skill) => skill.name) ?? [],
        inputSkillDiscovery: params.inputSkillDiscovery,
        confidence: params.confidence,
      },
    });
    params.assertActive();
    if (result === "stale") throw new Error("Prompt turn is no longer current");
  }

  type SkillCandidateDiscoveryResult = {
    visibleSkills: AvailableSkill[];
    nameCandidates: SkillNameCandidate[];
    retrievalCandidates: SkillQmdSearchHit[];
    retrievalSemanticScores: number[];
    retrievalCollections: Record<SkillCollectionKind, number>;
    fallbackReason?: SkillCandidatePoolFallbackReason;
    startedAtMs: number;
  };

  async function discoverSkillCandidates(params: {
    ctx: PluginHookAgentContext;
    routing: PromptBuildIdentity;
    refreshedConfig: ResolvedSkillHarnessPluginConfig;
    latestUserMessage: string;
    conversation: ReturnType<typeof limitConversationTurns>;
  }): Promise<SkillCandidateDiscoveryResult> {
    const startedAtMs = Date.now();
    const policy = params.refreshedConfig.routing.skills;
    const retrievalCollections: Record<SkillCollectionKind, number> = {
      meta: 0,
      body: 0,
      references: 0,
    };

    let inventory: Awaited<ReturnType<typeof scanAvailableSkills>> | undefined;
    try {
      inventory = await scanAvailableSkills({
        api,
        usageStats: {},
        agentId: params.routing.effectiveAgentId,
        bundledSkillsDir,
        nativeBundledSkillsDir: await getNativeBundledSkillsDir?.(),
        sharedRoots: sharedRoots(),
      });
    } catch (error) {
      logger.warn(formatErrorDiagnostic("skill inventory scan failed", error));
    }
    params.ctx.hookInvocation?.assertActive();

    const visibleSkills = inventory?.skills ?? [];
    let nameCandidates: SkillNameCandidate[] = [];
    let matchedTokens: string[] = [];
    let fallbackReason: SkillCandidatePoolFallbackReason | undefined;
    let nameMatchStatus: "completed" | "error" = "completed";
    let nameMatchError: string | undefined;
    const nameMatchStartedAtMs = Date.now();

    try {
      const nameMatchResult = matchAvailableSkillNamesWithTokens({
        skills: visibleSkills,
        input: params.latestUserMessage,
        options: params.refreshedConfig.skills.search.nameMatch,
      });
      nameCandidates = nameMatchResult.candidates;
      matchedTokens = nameMatchResult.matchedTokens;
    } catch (error) {
      nameMatchStatus = "error";
      nameMatchError = eventError(error);
      fallbackReason = "name-channel-unavailable";
      logger.warn(
        formatErrorDiagnostic("skill name candidate matching failed", error),
      );
    } finally {
      emitPipelineEvent(
        params.ctx,
        params.routing.resolvedSessionKey,
        "name-match",
        "completed",
        {
          status: nameMatchStatus,
          result: nameCandidates.map((candidate) => candidate.skillName),
          confidence: nameCandidates.length
            ? Math.max(...nameCandidates.map((candidate) => candidate.score))
            : undefined,
          ...(nameMatchError ? { error: nameMatchError } : {}),
          candidateCount: nameCandidates.length,
          matches: nameCandidates.map((candidate) => ({
            name: candidate.skillName,
            score: candidate.score,
          })),
          durationMs: Math.max(0, Date.now() - nameMatchStartedAtMs),
        },
      );
    }

    let retrievalCandidates: SkillQmdSearchHit[] = [];
    let retrievalSemanticScores: number[] = [];

    const searchSkills = async () => {
      const searchStartedAtMs = Date.now();
      let status: "completed" | "unavailable" | "timeout" | "error" =
        "unavailable";
      let searchError: string | undefined;
      let searchReason: string | undefined;
      let searchConfidence: number | undefined;
      let hits: { id: string; semanticScore: number | null }[] = [];
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (!inventory?.complete) {
          fallbackReason = "retrieval-unavailable";
          searchError = "visible skill catalog unavailable";
          return;
        }
        if (!qmdSkillIndex) {
          fallbackReason = "retrieval-unavailable";
          searchError = "qmd skill index unavailable";
          return;
        }
        const timeout = new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), policy.search.timeoutMs);
        });
        const outcome = await Promise.race([
          searchSkillIndex(
            qmdSkillIndex,
            {
              agentId: params.routing.effectiveAgentId,
              query: params.latestUserMessage,
              limit: policy.search.limit * 5,
              includeEvidence: true,
              visibleSkills,
            },
            {
              conversation: params.conversation,
              candidateTokens: matchedTokens,
            },
          )
            .then((hits) => ({ hits }))
            .catch((error) => ({ error })),
          timeout,
        ]);
        if (outcome === "timeout") {
          status = "timeout";
          fallbackReason = "retrieval-timeout";
          searchError = "qmd skill search timed out";
        } else if ("error" in outcome) {
          throw outcome.error;
        } else if (outcome.hits === undefined) {
          fallbackReason = "retrieval-unavailable";
          searchError = "qmd skill index unavailable";
        } else {
          status = "completed";
          hits = outcome.hits.map((hit) => ({
            id: hit.name,
            semanticScore: hit.semanticScore ?? null,
          }));
          retrievalSemanticScores = outcome.hits.flatMap((hit) =>
            hit.semanticScore === undefined ? [] : [hit.semanticScore],
          );
          retrievalCandidates = outcome.hits.filter(
            (hit) =>
              hit.semanticScore !== undefined &&
              roundToDecimals(hit.semanticScore, 2) >=
                roundToDecimals(policy.search.minCandidateScore, 2),
          );
          for (const hit of retrievalCandidates) {
            for (const collection of qmdCollections(hit).collections ?? []) {
              retrievalCollections[collection] += 1;
            }
          }
          const topHit = retrievalCandidates[0];
          if (topHit) {
            searchReason = `#1 ${topHit.name} · RRF ${topHit.score.toFixed(4)}`;
            searchConfidence = topHit.semanticScore;
          }
        }
      } catch (error) {
        status = "error";
        searchError = eventError(error);
        fallbackReason = "retrieval-unavailable";
        logger.warn(
          formatErrorDiagnostic("skill candidate retrieval failed", error),
        );
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        emitPipelineEvent(
          params.ctx,
          params.routing.resolvedSessionKey,
          "search",
          "completed",
          {
            status,
            result: retrievalCandidates.map((candidate) => candidate.name),
            ...(searchReason ? { reason: searchReason } : {}),
            ...(searchConfidence === undefined
              ? {}
              : { confidence: searchConfidence }),
            ...(searchError ? { error: searchError } : {}),
            minCandidateScore: policy.search.minCandidateScore,
            hits,
            candidateCount: retrievalCandidates.length,
            collectionHits: retrievalCollections,
            durationMs: Math.max(0, Date.now() - searchStartedAtMs),
          },
        );
      }
    };

    await searchSkills();

    return {
      visibleSkills,
      nameCandidates,
      retrievalCandidates,
      retrievalSemanticScores,
      retrievalCollections,
      fallbackReason,
      startedAtMs,
    };
  }

  async function runPromptBuildPipeline<T>(
    ctx: PluginHookAgentContext,
    sessionKey: string | undefined,
    timeoutMs: number,
    operation: (
      ctx: PluginHookAgentContext,
      assertActive: () => void,
      signal: AbortSignal,
    ) => Promise<T>,
    parentSignal: AbortSignal,
  ): Promise<T> {
    const startedAtMs = Date.now();
    emitPipelineEvent(ctx, sessionKey, "pipeline", "started");
    try {
      const result = await withPromptDeadline(
        timeoutMs,
        () => ctx.hookInvocation?.assertActive(),
        (assertActive, signal) =>
          promptExecutions.track(
            operation(
              { ...ctx, hookInvocation: { assertActive } },
              assertActive,
              signal,
            ),
          ),
        parentSignal,
      );
      ctx.hookInvocation?.assertActive();
      if (parentSignal.aborted)
        throw new Error("Skill Harness prompt operation cancelled");
      emitPipelineEvent(ctx, sessionKey, "pipeline", "completed", {
        durationMs: Math.max(0, Date.now() - startedAtMs),
      });
      return result;
    } catch (error) {
      emitPipelineEvent(ctx, sessionKey, "pipeline", "failed", {
        error: eventError(error),
        durationMs: Math.max(0, Date.now() - startedAtMs),
      });
      throw error;
    }
  }

  async function prepareDynamicRouting({
    event,
    ctx,
    routing,
    refreshedConfig,
    assertRequestActive,
    contributorSignal,
  }: {
    event: PluginHookBeforePromptBuildEvent;
    ctx: PluginHookAgentContext;
    routing: PromptBuildIdentity;
    refreshedConfig: ResolvedSkillHarnessPluginConfig;
    assertRequestActive: (allowFinalized?: boolean) => void;
    contributorSignal?: AbortSignal;
  }): Promise<string | undefined> {
    const { request, resolvedSessionKey } = routing;
    const admissionId = event.currentUserMessageId;
    const resolvedContext = { ...ctx, sessionKey: resolvedSessionKey };
    if (!isPromptBuildChatAllowed(resolvedContext, resolvedSessionKey)) {
      return undefined;
    }
    if (shouldSkipIntentAnalysis(resolvedContext)) {
      return undefined;
    }
    if (!isEligibleInteractiveSession(resolvedContext)) {
      return undefined;
    }

    const { latestUserMessage, conversation } = buildConversationContext(
      event,
      ctx,
      refreshedConfig,
    );
    ctx.hookInvocation?.assertActive();
    const requestLength = latestUserMessage.trim().length;
    if (requestLength === 0) {
      return undefined;
    }
    routing.association = await prepareTrackingTurn({
      ctx,
      routing,
      latestUserMessage,
      recentTurns:
        admissionId === undefined
          ? extractRecentTurns(event.messages, { finalRepliesOnly: true })
          : undefined,
    });
    assertRequestActive(true);
    if (!routing.association) {
      return undefined;
    }

    ctx.hookInvocation?.assertActive();
    if (
      tracker.getCurrentState(routing.association.sessionId)?.turnKey !==
      routing.association.turnKey
    ) {
      throw new Error("Skill Harness prompt turn superseded");
    }
    if (request) request.association = routing.association;
    promptExecutions.observe(routing.association);

    const routingConfig = refreshedConfig.routing;
    const { decision, minTriggerChars } = routingConfig;
    if (routingConfig.skills.search.limit === 0) {
      return undefined;
    }
    if (
      requestLength < (decision.enabled ? decision.minChars : minTriggerChars)
    ) {
      const reason = decision.enabled
        ? "below_min_chars"
        : "below_min_trigger_chars";
      emitPipelineEvent(
        ctx,
        routing.resolvedSessionKey,
        "pipeline",
        "skipped",
        {
          reason,
          decisionReason: reason,
          durationMs: 0,
        },
      );
      return undefined;
    }

    if (
      !deps.routingSelector &&
      !hasHostDecisionModel(api.config, routing.effectiveAgentId)
    ) {
      emitPipelineEvent(
        ctx,
        routing.resolvedSessionKey,
        "pipeline",
        "skipped",
        {
          reason: "unavailable",
          decisionReason: "unavailable",
          durationMs: 0,
        },
      );
      return;
    }

    logger.debug(
      `${contributorSignal ? "context engine contributor" : "before_prompt_build hook"} triggered ${JSON.stringify(
        {
          hasSessionId: Boolean(ctx.sessionId),
          hasSessionKey: Boolean(ctx.sessionKey),
          hasRunId: Boolean(ctx.runId),
          hasModelProviderId: Boolean(ctx.modelProviderId),
          hasModelId: Boolean(ctx.modelId),
        },
      )}`,
    );

    const runDynamic =
      request?.admissionId !== undefined
        ? promptExecutions.runRequest.bind(promptExecutions, request)
        : promptExecutions.run.bind(promptExecutions);
    const association = routing.association;
    const assertTurnCurrent = () => {
      assertRequestActive();
      if (
        tracker.getCurrentState(association.sessionId)?.turnKey !==
        association.turnKey
      ) {
        throw new Error("Skill Harness prompt turn superseded");
      }
    };
    const dynamicContext = await runDynamic(
      association,
      async (executionSignal) => {
        const turnSignal = contributorSignal
          ? AbortSignal.any([executionSignal, contributorSignal])
          : executionSignal;
        if (decision.enabled) {
          turnSignal.throwIfAborted();
          assertTurnCurrent();
          const startedAt = Date.now();
          emitPipelineEvent(
            ctx,
            routing.resolvedSessionKey,
            "decision",
            "started",
          );
          const gateResult = await evaluateRoutingDecisionGate({
            api,
            config: refreshedConfig,
            agentId: routing.effectiveAgentId,
            latestUserMessage,
            conversation,
            signal: turnSignal,
            assertCurrent: assertTurnCurrent,
            trackEvaluation: (evaluation) => {
              promptExecutions.track(evaluation);
            },
          });
          turnSignal.throwIfAborted();
          assertTurnCurrent();
          const durationMs = Math.max(0, Date.now() - startedAt);
          if (gateResult.status === "ok") {
            const { probability } = gateResult;
            const { threshold } = decision;
            if (probability < threshold) {
              logger.debug(
                `routing Decision gate skipped probability=${probability} threshold=${threshold} durationMs=${durationMs}`,
              );
              emitPipelineEvent(
                ctx,
                routing.resolvedSessionKey,
                "pipeline",
                "skipped",
                {
                  decision: "skip",
                  reason: "below_threshold",
                  decisionReason: "below_threshold",
                  probability,
                  threshold,
                  durationMs,
                },
              );
              return undefined;
            }
            emitPipelineEvent(
              ctx,
              routing.resolvedSessionKey,
              "decision",
              "completed",
              {
                decision: "allow",
                probability,
                threshold,
                durationMs,
              },
            );
          } else {
            const metadata = {
              decision: "fallback" as const,
              decisionReason: gateResult.reason,
              durationMs,
            };
            if (requestLength < minTriggerChars) {
              emitPipelineEvent(
                ctx,
                routing.resolvedSessionKey,
                "pipeline",
                "skipped",
                {
                  ...metadata,
                  reason: "below_min_trigger_chars",
                },
              );
              return undefined;
            }
            emitPipelineEvent(
              ctx,
              routing.resolvedSessionKey,
              "decision",
              "completed",
              {
                ...metadata,
                reason: gateResult.reason,
              },
            );
          }
        }
        return runPromptBuildPipeline(
          ctx,
          routing.resolvedSessionKey,
          promptRoutingBudgetMs(routingConfig, "pipeline"),
          async (ctx, assertDeadlineActive, pipelineSignal) => {
            const assertActive = () => {
              assertDeadlineActive();
              assertTurnCurrent();
            };
            ctx = { ...ctx, hookInvocation: { assertActive } };
            assertActive();
            const skillDiscoveryResult = await discoverSkillCandidates({
              ctx,
              routing,
              refreshedConfig,
              latestUserMessage,
              conversation,
            });

            assertActive();
            const originalIdentities = new Set<string>();
            const unionPool = fuseNameAndQmdRrf({
              visibleSkills: skillDiscoveryResult.visibleSkills,
              nameCandidates: skillDiscoveryResult.nameCandidates,
              qmdHits: skillDiscoveryResult.retrievalCandidates,
              nameMatchWeight:
                refreshedConfig.skills.search.collectionWeights.nameMatch,
            }).filter(({ skill }) => {
              const identity = canonicalIdentity(skill.name);
              if (originalIdentities.has(identity)) return false;
              originalIdentities.add(identity);
              return true;
            });
            const originalSkills = unionPool.map(({ skill }) => skill);

            const graphResolver =
              originalSkills.length > 0 && deps.dataRoot
                ? await createRelationGraphResolver(
                    deps.dataRoot,
                    skillDiscoveryResult.visibleSkills,
                  )
                : undefined;
            const relationGraph = graphResolver
              ? await graphResolver.resolve(
                  originalSkills.map((skill) => skill.name),
                )
              : new Map();
            const related = expandRelatedCandidates(
              originalSkills,
              skillDiscoveryResult.visibleSkills,
              relationGraph,
            );
            const superset = buildSkillCandidateSuperset({
              originals: unionPool,
              expanded: related.candidateSkills,
              expandedNames: related.added,
              visibleSkills: skillDiscoveryResult.visibleSkills,
            });
            if (related.added.length > 0 && graphResolver) {
              assertActive();
              const expandedGraph = await graphResolver.resolve(related.added);
              for (const [key, edges] of expandedGraph) {
                if (!relationGraph.has(key)) relationGraph.set(key, edges);
              }
            }
            const relationEvidence = collectRelationEvidence(
              superset.candidateSkills,
              skillDiscoveryResult.visibleSkills,
              relationGraph,
            );
            assertActive();

            let relationDecisions: RelationDecision[] = [];
            let confidence = 0;
            let matchedSkills: readonly AvailableSkill[] = [];
            let selectedSkills: string[] = [];
            let rerankStatus:
              "completed" | "skipped" | "unavailable" | "error" = "skipped";
            let rerankError: string | undefined;
            const rerankStartedAtMs = Date.now();
            const candidateByIdentity = new Map(
              superset.candidateSkills.map((skill) => [
                canonicalIdentity(skill.name),
                skill,
              ]),
            );

            if (superset.candidateSkills.length > 0) {
              try {
                const llmResult = await withPromptDeadline(
                  refreshedConfig.routing.timeoutMs,
                  assertActive,
                  async (assertSelectorActive, signal) =>
                    promptExecutions.track(
                      effectiveRoutingSelector({
                        api,
                        config: refreshedConfig,
                        agentId: routing.effectiveAgentId,
                        sessionKey: routing.resolvedSessionKey,
                        sessionId: ctx.sessionId,
                        conversation,
                        latest: latestUserMessage,
                        messageProvider: ctx.messageProvider,
                        channelId: ctx.channelId,
                        candidateSkills: superset.candidateSkills,
                        candidateSources: superset.candidateSources,
                        relatedEvidence: related.evidence,
                        relationEvidence,
                        dataRoot: deps.dataRoot,
                        signal,
                        assertActive: assertSelectorActive,
                      }),
                    ),
                  pipelineSignal,
                );
                assertActive();

                if (llmResult) {
                  rerankStatus = "completed";
                  relationDecisions = llmResult.relationDecisions ?? [];
                  confidence = llmResult.confidence;
                  selectedSkills = [...llmResult.skills];

                  matchedSkills = [
                    ...new Set(llmResult.skills.map(canonicalIdentity)),
                  ]
                    .flatMap((name) => {
                      const skill = candidateByIdentity.get(name);
                      return skill ? [skill] : [];
                    })
                    .slice(0, refreshedConfig.routing.skills.search.limit);
                } else {
                  rerankStatus = "unavailable";
                  rerankError = "Routing selection unavailable";
                }
              } catch (error) {
                rerankStatus = "error";
                rerankError = "Routing selection failed";
                logger.warn(
                  `routing selector execution failed ${JSON.stringify({
                    reason: "selection-failed",
                  })}`,
                );
              }
            }

            assertActive();
            const injectedCollections: Record<SkillCollectionKind, number> = {
              meta: 0,
              body: 0,
              references: 0,
            };
            const injectedCandidates: InputSkillDiscovery["injectedSkills"] =
              unionPool
                .filter(({ skill }) =>
                  matchedSkills.some((matched) => matched.name === skill.name),
                )
                .map((candidate) => {
                  const attribution = skillDiscoveryAttribution(candidate);
                  for (const col of attribution.collections ?? []) {
                    injectedCollections[col] += 1;
                  }
                  return attribution;
                });

            const finalSkillNames = new Set(
              matchedSkills.map((skill) => canonicalIdentity(skill.name)),
            );
            relationDecisions = relationDecisions.map((decision) => ({
              ...decision,
              injected:
                decision.score >=
                  refreshedConfig.routing.skills.rerank
                    .relatedRelevanceThreshold &&
                finalSkillNames.has(canonicalIdentity(decision.skill)),
            }));
            for (const skill of matchedSkills) {
              const sources = superset.candidateSources[skill.name] ?? [];
              const recorded = injectedCandidates.find(
                (candidate) => candidate.name === skill.name,
              );
              if (recorded) {
                recorded.sources = sources;
              } else {
                injectedCandidates.push({
                  name: skill.name,
                  source: "related-declared",
                  sources,
                });
              }
            }
            const contributedBy: string[] = [];
            if (
              injectedCandidates.some(
                (candidate) =>
                  candidate.sources?.includes("related-declared") ??
                  candidate.source === "related-declared",
              )
            )
              contributedBy.push("related-declared");
            if (
              skillDiscoveryResult.nameCandidates.some((candidate) =>
                finalSkillNames.has(canonicalIdentity(candidate.skillName)),
              )
            ) {
              contributedBy.push("name-match");
            }
            if (
              skillDiscoveryResult.retrievalCandidates.some((candidate) =>
                finalSkillNames.has(canonicalIdentity(candidate.name)),
              )
            ) {
              contributedBy.push("search");
            }

            const inputSkillDiscovery: InputSkillDiscovery = {
              nameCandidates: skillDiscoveryResult.nameCandidates.length,
              retrievalAttempted: Boolean(qmdSkillIndex),
              retrievalCandidates:
                skillDiscoveryResult.retrievalCandidates.length,
              retrievalSemanticScores:
                skillDiscoveryResult.retrievalSemanticScores,
              candidateCount: superset.candidateSkills.length,
              ...(related.added.length
                ? { relatedCandidates: related.added }
                : {}),
              ...(relationDecisions.length ? { relationDecisions } : {}),
              injectedSkills: injectedCandidates,
              retrievalCollections: skillDiscoveryResult.retrievalCollections,
              injectedCollections,
              ...(skillDiscoveryResult.fallbackReason
                ? { fallbackReason: skillDiscoveryResult.fallbackReason }
                : {}),
              durationMs: Math.max(
                0,
                Date.now() - skillDiscoveryResult.startedAtMs,
              ),
            };

            const preservePersistedSelection =
              request?.admissionId !== undefined &&
              rerankStatus !== "completed" &&
              Boolean(
                tracker.getCurrentState(association.sessionId)?.matchedSkills
                  ?.length,
              );
            if (!preservePersistedSelection) {
              await recordPromptBuildSession({
                assertActive,
                association,
                latestUserMessage,
                matchedSkills,
                inputSkillDiscovery,
                confidence,
              });
            }
            assertActive();

            emitPipelineEvent(
              ctx,
              routing.resolvedSessionKey,
              "rerank",
              "completed",
              {
                status: rerankStatus,
                result: matchedSkills.map((skill) => skill.name),
                reason: contributedBy,
                ...(rerankStatus === "completed" ? { confidence } : {}),
                ...(rerankError ? { error: rerankError } : {}),
                selectedSkills,
                candidateCount: superset.candidateSkills.length,
                relatedCandidates: related.added,
                ...(relationDecisions.length ? { relationDecisions } : {}),
                injectedCount: matchedSkills.length,
                injectedSkills: matchedSkills.map((s) => s.name),
                durationMs: Math.max(0, Date.now() - rerankStartedAtMs),
              },
            );

            if (matchedSkills.length === 0) {
              return undefined;
            }
            return buildRoutingContext({
              matchedSkills,
              relationDecisions,
              relationRelevanceThreshold:
                refreshedConfig.routing.skills.rerank.relatedRelevanceThreshold,
            });
          },
          turnSignal,
        );
      },
    );
    assertRequestActive();
    ctx.hookInvocation?.assertActive();
    promptExecutions.assertActive();
    if (
      tracker.getCurrentState(routing.association.sessionId)?.turnKey !==
      routing.association.turnKey
    ) {
      throw new Error("Skill Harness prompt turn superseded");
    }
    return dynamicContext;
  }

  return {
    buildConversationContext,
    prepareDynamicRouting,
  };
}
