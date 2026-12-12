import type { RecentTurn } from "../types.js";
import { logger } from "../api.js";
import { SessionTracker } from "../session/index.js";
import { isInternalUserTurn } from "../classification/index.js";
import {
  isEnabledForAgent,
  resolveStatusUpdateAgentId,
  shouldSkipIntentAnalysis,
  shouldSkipSkillSystemContext,
  resolveCanonicalSessionKeyFromSessionId,
} from "../session/index.js";
import type {
  HookDeps,
  PluginHookAgentContext,
  PluginHookBeforePromptBuildEvent,
  PluginHookBeforePromptBuildResult,
} from "./types.js";
import {
  canUpdateSessionKey,
  normalizeTurnAssociationKey,
  SESSION_KEY_PRIORITY,
  TurnAssociationRegistry,
  type SessionKeyVersion,
  type TurnAssociation,
} from "./turn-associations.js";
import { ToolFallbackRegistry } from "./tool-fallback-registry.js";
import {
  SKILL_HARNESS_ROUTING_CONTEXT,
  SKILL_HARNESS_SYSTEM_CONTEXT,
} from "./system-context.js";

import {
  PromptExecutions,
  type PromptRequestOwner,
} from "./prompt-executions.js";
import { sanitizePromptInput } from "../classification/conversation-turns.js";
import {
  getOrCreateTurnContextRegistry,
  hashTurnPrompt,
  type TurnContextRequest,
  type TurnContextContribution,
} from "./turn-context-registry.js";
import { promptRoutingBudgetMs, withPromptDeadline } from "./prompt-budget.js";

import {
  type PendingNativeRun,
  updatePendingSessionKey,
  matchPendingCallback,
} from "./pending-native-run.js";
import { createWorkingSetContext } from "./working-set.js";
import {
  createRoutingPipeline,
  type PromptBuildIdentity,
} from "./routing-pipeline.js";
import type { createTurnFinalization } from "./turn-finalization.js";

function toPromptBuildResult(
  prependContext?: string,
  workingSetContext?: string,
  includeRoutingContext = true,
): PluginHookBeforePromptBuildResult {
  const systemContext = includeRoutingContext
    ? `${SKILL_HARNESS_SYSTEM_CONTEXT}\n\n${SKILL_HARNESS_ROUTING_CONTEXT}`
    : SKILL_HARNESS_SYSTEM_CONTEXT;
  const appendSystemContext = workingSetContext
    ? `${systemContext}\n\n${workingSetContext}`
    : systemContext;
  return {
    ...(prependContext ? { prependContext } : {}),
    appendSystemContext,
  };
}

export function createPromptHooks({
  deps,
  tracker,
  turnAssociations,
  promptExecutions,
  pendingNativeRuns,
  finalization,
  toolFallbacks,
}: {
  deps: HookDeps;
  tracker: SessionTracker;
  turnAssociations: TurnAssociationRegistry;
  promptExecutions: PromptExecutions<string | undefined>;
  pendingNativeRuns: Map<string, PendingNativeRun>;
  toolFallbacks: ToolFallbackRegistry;
  finalization: ReturnType<typeof createTurnFinalization>;
}) {
  const { api, config, refreshLiveConfigFromRuntime } = deps;
  const { onAgentLifecycleEvent, promotePendingAttempts } = finalization;
  const resolveWorkingSetContext = createWorkingSetContext(deps);
  const { buildConversationContext, prepareDynamicRouting } =
    createRoutingPipeline({
      deps,
      tracker,
      promptExecutions,
      prepareTrackingTurn,
    });
  const anonymousPreparations = new Map<string, Promise<unknown>>();
  let nextPromptInvocationSeq = 0;
  async function resolvePromptBuildIdentity(
    ctx: PluginHookAgentContext,
    request: PromptRequestOwner<string | undefined> | undefined,
    nativeAdmission: boolean,
    sessionKeySeq: number,
  ): Promise<PromptBuildIdentity> {
    const resolvedAgentId = resolveStatusUpdateAgentId(ctx);
    let resolvedSessionKey = ctx.sessionKey?.trim() || undefined;
    let sessionKeyPriority: SessionKeyVersion["sessionKeyPriority"] =
      resolvedSessionKey
        ? SESSION_KEY_PRIORITY.host
        : SESSION_KEY_PRIORITY.none;
    if (!resolvedSessionKey && resolvedAgentId) {
      if (request?.state === "finalized") {
        resolvedSessionKey = request.resolvedSessionKey;
        if (resolvedSessionKey) {
          sessionKeyPriority = request.sessionKeyPriority;
          sessionKeySeq = request.sessionKeySeq ?? sessionKeySeq;
        }
      } else if (!nativeAdmission || request) {
        const lookup = () =>
          resolveCanonicalSessionKeyFromSessionId({
            api,
            agentId: resolvedAgentId,
            sessionId: ctx.sessionId,
          });
        resolvedSessionKey = request
          ? await promptExecutions.lookupRequest(request, lookup)
          : await promptExecutions.track(lookup());
        if (normalizeTurnAssociationKey(resolvedSessionKey))
          sessionKeyPriority = SESSION_KEY_PRIORITY.sdk;
      }
    }
    resolvedSessionKey = resolvedSessionKey?.trim() || undefined;
    if (
      !resolvedSessionKey &&
      resolvedAgentId &&
      ctx.sessionId &&
      request?.admissionId !== undefined
    ) {
      resolvedSessionKey =
        tracker
          .getNativeTurnIdentity?.(
            ctx.sessionId,
            resolvedAgentId,
            request.admissionId,
          )
          ?.sessionKey?.trim() || undefined;
      if (resolvedSessionKey)
        sessionKeyPriority = SESSION_KEY_PRIORITY.persisted;
    }
    return {
      effectiveAgentId: resolvedAgentId,
      resolvedSessionKey,
      sessionKeyPriority,
      sessionKeySeq,
      request,
    };
  }

  function retainPromptSessionKey(
    request: PromptRequestOwner<string | undefined>,
    identity: PromptBuildIdentity,
    options?: { independentLookup?: boolean },
  ): void {
    const shareIdentity =
      !options?.independentLookup ||
      identity.sessionKeyPriority === SESSION_KEY_PRIORITY.host;
    const useShared =
      !options?.independentLookup ||
      request.sessionKeyPriority === SESSION_KEY_PRIORITY.host;
    if (
      shareIdentity &&
      identity.resolvedSessionKey &&
      (!request.resolvedSessionKey || canUpdateSessionKey(request, identity))
    ) {
      request.resolvedSessionKey = identity.resolvedSessionKey;
      request.sessionKeyPriority = identity.sessionKeyPriority;
      request.sessionKeySeq = identity.sessionKeySeq;
    } else if (
      useShared &&
      request.resolvedSessionKey &&
      (!identity.resolvedSessionKey || canUpdateSessionKey(identity, request))
    ) {
      identity.resolvedSessionKey = request.resolvedSessionKey;
      identity.sessionKeyPriority = request.sessionKeyPriority;
      identity.sessionKeySeq = request.sessionKeySeq;
    }
  }

  async function bindNativeReplay(
    runId: string | undefined,
    owner: PromptRequestOwner<string | undefined>,
    replay: TurnAssociation,
    identity: PromptBuildIdentity,
  ): Promise<boolean> {
    if (!identity.resolvedSessionKey && replay.sessionKey) {
      identity.resolvedSessionKey = replay.sessionKey;
      identity.sessionKeyPriority = SESSION_KEY_PRIORITY.persisted;
    }
    const bound = turnAssociations.bindNativeRun(
      runId,
      owner,
      {
        ...replay,
        sessionKey: identity.resolvedSessionKey,
      },
      {
        sessionKeyPriority: identity.sessionKeyPriority,
        sessionKeySeq: identity.sessionKeySeq,
      },
    );
    if (replay.finalized) turnAssociations.markAssociationTerminal(replay);
    if (!runId || bound !== "bound" || replay.finalized) return false;
    return drainPendingNativeRun(runId, owner);
  }

  async function drainPendingNativeRun(
    runId: string,
    owner: object,
  ): Promise<boolean> {
    const pending = pendingNativeRuns.get(runId);
    if (pending?.owner !== owner) return false;
    const association = turnAssociations.resolve(runId);
    if (!association) return false;

    const settlement = matchPendingCallback(
      pending.settlements,
      association,
      (candidate) => candidate.sessionId,
    );
    // An in-flight lookup can still bind a newer canonical key for this run.
    if (!settlement) return false;
    promotePendingAttempts(pending, association);
    pendingNativeRuns.delete(runId);
    await onAgentLifecycleEvent(settlement);
    return true;
  }

  async function prepareTrackingTurn(params: {
    ctx: PluginHookAgentContext;
    routing: PromptBuildIdentity;
    latestUserMessage: string;
    recentTurns?: readonly RecentTurn[];
  }): Promise<TurnAssociation | undefined> {
    const sessionId =
      params.routing.request?.sessionId ??
      params.ctx.sessionId ??
      tracker.resolveCurrentSessionId({
        sessionKey: params.routing.resolvedSessionKey ?? params.ctx.sessionKey,
      });
    if (!sessionId) return;
    promptExecutions.assertActive();
    const runId = params.ctx.runId?.trim();
    const request = params.routing.request;
    if (request?.admissionId !== undefined) {
      const hostSessionKey =
        params.routing.resolvedSessionKey ||
        params.ctx.sessionKey?.trim() ||
        undefined;
      const assertActive = (allowFinalized = false) => {
        promptExecutions.assertRequestCurrent(request, allowFinalized);
        params.ctx.hookInvocation?.assertActive();
      };
      const preparedAssociation = await promptExecutions.prepareRequest(
        request,
        async () => {
          assertActive();
          const prepared = await tracker.preparePromptTurn({
            sessionId,
            sessionKey: hostSessionKey,
            agentId: params.routing.effectiveAgentId,
            forceNew: true,
            nativeAdmissionId: request.admissionId,
            input: params.latestUserMessage,
            startedAt: new Date().toISOString(),
            recentTurns: params.recentTurns,
            assertActive,
          });
          assertActive(
            "identity" in prepared && prepared.identity.finalized === true,
          );
          if (!("identity" in prepared)) return;
          return {
            sessionId,
            sessionKey: hostSessionKey || prepared.identity.sessionKey,
            turnKey: prepared.identity.turnKey,
            ...(prepared.identity.finalized
              ? { finalized: true as const }
              : {}),
          };
        },
      );
      assertActive(preparedAssociation?.finalized === true);
      if (!preparedAssociation) return;
      const association = {
        ...preparedAssociation,
        sessionKey: hostSessionKey || preparedAssociation.sessionKey,
      };
      if (runId) {
        // An ambiguous run alias must not conflate independent admissions.
        const bound = turnAssociations.bindNativeRun(
          runId,
          request,
          association,
          {
            sessionKeyPriority: hostSessionKey
              ? params.routing.sessionKeyPriority
              : SESSION_KEY_PRIORITY.persisted,
            sessionKeySeq: params.routing.sessionKeySeq,
          },
        );
        if (
          bound === "bound" &&
          !association.finalized &&
          (await drainPendingNativeRun(runId, request))
        )
          return;
      } else {
        const reservation = turnAssociations.reserveAnonymous();
        if (reservation.status === "reserved")
          turnAssociations.bindAnonymous(reservation.token, association);
      }
      if (association.finalized) {
        request.association = association;
        promptExecutions.finalizeAssociation(association);
        turnAssociations.markAssociationTerminal(association);
        toolFallbacks.markAssociationTerminal(association);
        return;
      }
      return association;
    }
    if (!runId) {
      const previous =
        anonymousPreparations.get(sessionId) ?? Promise.resolve();
      const work = promptExecutions.track(
        previous
          .catch(() => {})
          .then(() => prepareTrackingTurnReserved(params, sessionId, runId)),
      );
      anonymousPreparations.set(sessionId, work);
      try {
        return await work;
      } finally {
        if (anonymousPreparations.get(sessionId) === work)
          anonymousPreparations.delete(sessionId);
      }
    }
    return promptExecutions.track(
      prepareTrackingTurnReserved(params, sessionId, runId),
    );
  }

  async function prepareTrackingTurnReserved(
    params: {
      ctx: PluginHookAgentContext;
      routing: PromptBuildIdentity;
      latestUserMessage: string;
      recentTurns?: readonly RecentTurn[];
    },
    sessionId: string,
    runId: string | undefined,
  ): Promise<TurnAssociation | undefined> {
    promptExecutions.assertActive();
    if (params.routing.request)
      promptExecutions.assertRequestCurrent(params.routing.request);
    params.ctx.hookInvocation?.assertActive();
    const reservation = runId
      ? turnAssociations.reserve(runId)
      : turnAssociations.reserveAnonymous();
    if (reservation.status === "full" || reservation.status === "ambiguous") {
      return;
    }
    if (reservation.status === "invalid") return;
    if (reservation.status === "existing") {
      if (reservation.association.sessionId !== sessionId) {
        turnAssociations.bindExisting(runId, {
          sessionId,
          turnKey: reservation.association.turnKey,
        });
        return;
      }
      return reservation.association;
    }

    try {
      const prepared = await tracker.preparePromptTurn({
        sessionId,
        sessionKey: params.routing.resolvedSessionKey ?? params.ctx.sessionKey,
        agentId: params.routing.effectiveAgentId,
        runId,
        input: params.latestUserMessage,
        startedAt: new Date().toISOString(),
        recentTurns: params.recentTurns,
        assertActive: () => {
          promptExecutions.assertActive();
          if (params.routing.request)
            promptExecutions.assertRequestCurrent(params.routing.request);
          params.ctx.hookInvocation?.assertActive();
        },
      });
      promptExecutions.assertActive();
      if (params.routing.request)
        promptExecutions.assertRequestCurrent(params.routing.request);
      params.ctx.hookInvocation?.assertActive();
      if (!("identity" in prepared)) {
        if (reservation.status === "reserved") {
          turnAssociations.release(reservation.token);
        }
        return;
      }
      const association: TurnAssociation = {
        sessionId,
        sessionKey:
          params.routing.resolvedSessionKey ||
          params.ctx.sessionKey?.trim() ||
          prepared.identity.sessionKey ||
          undefined,
        turnKey: prepared.identity.turnKey,
        ...(prepared.identity.finalized ? { finalized: true as const } : {}),
      };
      const bound =
        reservation.status === "reserved"
          ? runId
            ? turnAssociations.bind(reservation.token, runId, association)
            : turnAssociations.bindAnonymous(reservation.token, association)
          : turnAssociations.bindExisting(runId, association);
      if (bound !== "bound") return;
      if (association.finalized) {
        promptExecutions.finalizeAssociation(association);
        turnAssociations.markAssociationTerminal(association);
        toolFallbacks.markAssociationTerminal(association);
        return;
      }
      return association;
    } catch (error) {
      if (reservation.status === "reserved") {
        turnAssociations.release(reservation.token);
      }
      throw error;
    }
  }

  async function onBeforePromptBuild(
    event: PluginHookBeforePromptBuildEvent,
    ctx: PluginHookAgentContext,
  ): Promise<PluginHookBeforePromptBuildResult | undefined> {
    const invocationSeq = ++nextPromptInvocationSeq;
    const runId = normalizeTurnAssociationKey(ctx.runId);
    let resolvedSessionKey = ctx.sessionKey;
    let staticContextEligible = false;
    let workingSetContext: string | undefined;
    let intentContextEnabled = false;
    let request: PromptRequestOwner<string | undefined> | undefined;
    let pendingNative: PendingNativeRun | undefined;
    try {
      ctx.hookInvocation?.assertActive();
      // Preserve static-only fallback after dynamic shutdown for a supplied key.
      // A lookup already pending at shutdown still fails its original fences.
      if (promptExecutions.isStopped) {
        if (
          !ctx.sessionKey?.trim() ||
          shouldSkipSkillSystemContext(ctx) ||
          ctx.inputProvenance?.kind === "inter_session" ||
          ctx.inputProvenance?.kind === "internal_system" ||
          (event.currentUserMessage === undefined && isInternalUserTurn(event))
        )
          return;
        const staticContext = await resolveWorkingSetContext(
          resolveStatusUpdateAgentId(ctx),
        );
        ctx.hookInvocation?.assertActive();
        return toPromptBuildResult(
          undefined,
          staticContext,
          isEnabledForAgent(config(), resolveStatusUpdateAgentId(ctx)),
        );
      }
      promptExecutions.assertActive();
      const admissionId =
        typeof event.currentUserMessageId === "string"
          ? event.currentUserMessageId
          : undefined;
      const ownerSessionId =
        ctx.sessionId ??
        tracker.resolveCurrentSessionId?.({ sessionKey: ctx.sessionKey });
      const claimPromptRequest = () => {
        const legacyInput =
          admissionId === undefined && !runId
            ? buildConversationContext(
                event,
                ctx,
                config(),
              ).latestUserMessage.trim()
            : undefined;
        return ownerSessionId
          ? promptExecutions.claimRequest(
              {
                agentId: resolveStatusUpdateAgentId(ctx),
                sessionId: ownerSessionId,
                admissionId,
                runId,
                legacyInput,
              },
              (agentId, sessionId, id) =>
                tracker.getNativeTurnIdentity?.(sessionId, agentId, id),
            )
          : undefined;
      };
      const modeAtEntry = config().routing.turnContextMode;
      const engineAttempt = (sessionKey: string | undefined) =>
        getOrCreateTurnContextRegistry().wasAttempted({
          contributorId: "skill-harness",
          runId,
          sessionId: ownerSessionId,
          sessionKey,
          promptHash: hashTurnPrompt(event.currentUserMessage ?? event.prompt),
        });
      // Preserve synchronous admission order on the hook path. A static-only hook
      // must not supersede an anonymous contributor when the host later supplies a run ID.
      const initialAttempt =
        admissionId === undefined && modeAtEntry !== "hook"
          ? engineAttempt(ctx.sessionKey?.trim())
          : undefined;
      const deferClaim =
        admissionId === undefined &&
        (modeAtEntry === "context-engine" || Boolean(initialAttempt));
      if (!deferClaim) request = claimPromptRequest();
      const nativeRequest =
        request?.admissionId !== undefined ? request : undefined;
      const replay =
        nativeRequest?.retainedReplay ??
        (nativeRequest?.state !== "current"
          ? nativeRequest?.association
          : undefined);
      const hostKey = normalizeTurnAssociationKey(ctx.sessionKey);
      let nativeClaim: "claimed" | "same-owner" | "blocked" | undefined;
      if (admissionId !== undefined && runId) {
        const owner = request ?? {};
        nativeClaim = turnAssociations.claimNativeRun(
          runId,
          owner,
          ownerSessionId,
          hostKey,
          request?.association ?? request?.retainedReplay,
          {
            sessionKeyPriority: SESSION_KEY_PRIORITY.host,
            sessionKeySeq: invocationSeq,
          },
        );
        if (nativeClaim === "blocked") {
          pendingNativeRuns.delete(runId);
        } else if (!replay?.finalized && request?.state !== "finalized") {
          pendingNative = pendingNativeRuns.get(runId) ?? {
            owner,
            request,
            sessionId: ownerSessionId,
            invocations: 0,
            attempts: new Map(),
            settlements: new Map(),
          };
          updatePendingSessionKey(pendingNative, hostKey, {
            sessionKeyPriority: SESSION_KEY_PRIORITY.host,
            sessionKeySeq: invocationSeq,
          });
          pendingNative.invocations++;
          pendingNativeRuns.set(runId, pendingNative);
        }
      }
      const assertRequestActive = (allowFinalized = false) => {
        ctx.hookInvocation?.assertActive();
        promptExecutions.assertActive();
        if (request && !replay)
          promptExecutions.assertRequestCurrent(request, allowFinalized);
      };
      assertRequestActive(true);
      if (
        nativeRequest &&
        hostKey &&
        nativeClaim !== "blocked" &&
        !replay?.finalized &&
        nativeRequest.state !== "finalized"
      ) {
        retainPromptSessionKey(nativeRequest, {
          effectiveAgentId: resolveStatusUpdateAgentId(ctx),
          resolvedSessionKey: hostKey,
          sessionKeyPriority: SESSION_KEY_PRIORITY.host,
          sessionKeySeq: invocationSeq,
          request: nativeRequest,
        });
      }
      const independentLookup = Boolean(replay);
      const routing = await resolvePromptBuildIdentity(
        ctx,
        independentLookup ? undefined : request,
        !independentLookup && admissionId !== undefined,
        invocationSeq,
      );
      assertRequestActive(true);
      async function bindTrackedNativeAdmission(): Promise<void> {
        if (!nativeRequest) return;
        let tracked = nativeRequest.retainedReplay ?? nativeRequest.association;
        if (!tracked && nativeRequest.preparation) {
          const prepared = await nativeRequest.preparation.catch(
            () => undefined,
          );
          assertRequestActive(true);
          retainPromptSessionKey(nativeRequest, routing, { independentLookup });
          updatePendingSessionKey(
            pendingNative,
            routing.resolvedSessionKey,
            routing,
          );
          tracked =
            nativeRequest.retainedReplay ??
            nativeRequest.association ??
            prepared;
        }
        if (tracked) {
          await bindNativeReplay(runId, nativeRequest, tracked, routing);
          assertRequestActive(true);
        }
      }
      if (nativeRequest) {
        retainPromptSessionKey(nativeRequest, routing, { independentLookup });
        updatePendingSessionKey(
          pendingNative,
          routing.resolvedSessionKey,
          routing,
        );
        turnAssociations.updatePendingNativeRunSessionKey(
          runId,
          nativeRequest,
          routing.resolvedSessionKey,
          routing,
        );
        if (
          nativeRequest.retainedReplay ||
          nativeRequest.association ||
          nativeRequest.preparation
        )
          await bindTrackedNativeAdmission();
        if (nativeRequest.retainedReplay) return;
      }
      resolvedSessionKey = routing.resolvedSessionKey ?? resolvedSessionKey;

      const resolvedContext = {
        ...ctx,
        sessionKey: resolvedSessionKey,
      };
      if (shouldSkipSkillSystemContext(resolvedContext)) return;
      if (
        ctx.inputProvenance?.kind === "inter_session" ||
        ctx.inputProvenance?.kind === "internal_system" ||
        (event.currentUserMessage === undefined && isInternalUserTurn(event))
      )
        return;

      ctx.hookInvocation?.assertActive();
      staticContextEligible = true;
      refreshLiveConfigFromRuntime();
      const refreshedConfig = config();
      intentContextEnabled = isEnabledForAgent(
        refreshedConfig,
        routing.effectiveAgentId,
      );
      workingSetContext = await promptExecutions.track(
        resolveWorkingSetContext(routing.effectiveAgentId),
      );
      assertRequestActive(true);
      if (nativeRequest) {
        retainPromptSessionKey(nativeRequest, routing, { independentLookup });
        updatePendingSessionKey(
          pendingNative,
          routing.resolvedSessionKey,
          routing,
        );
        // A no-op await here would let another invocation start preparation
        // between checking for tracked work and deciding whether to route.
        if (nativeRequest.association || nativeRequest.preparation)
          await bindTrackedNativeAdmission();
        resolvedSessionKey = routing.resolvedSessionKey ?? resolvedSessionKey;
      }
      const mode = refreshedConfig.routing.turnContextMode;
      if (admissionId === undefined && mode !== "hook") {
        const attempted =
          initialAttempt && ctx.sessionKey?.trim() === resolvedSessionKey
            ? initialAttempt
            : (engineAttempt(resolvedSessionKey) ?? initialAttempt);
        if (!attempted && mode === "context-engine") {
          logger.debug(
            "context engine did not attempt skill routing; emitting static guidance only",
          );
        }
        if (attempted || mode === "context-engine") {
          return toPromptBuildResult(
            undefined,
            workingSetContext,
            intentContextEnabled,
          );
        }
      }
      if (
        !intentContextEnabled ||
        (admissionId !== undefined &&
          (!request || replay || request.state === "finalized"))
      ) {
        return toPromptBuildResult(
          undefined,
          workingSetContext,
          intentContextEnabled,
        );
      }
      if (deferClaim) {
        request = claimPromptRequest();
        routing.request = request;
      }

      const dynamicContext = await prepareDynamicRouting({
        event,
        ctx,
        routing,
        refreshedConfig,
        assertRequestActive,
      });
      return toPromptBuildResult(
        dynamicContext,
        workingSetContext,
        intentContextEnabled,
      );
    } catch (err) {
      logger.warn(
        `before_prompt_build hook error ${JSON.stringify({
          errorType: err instanceof Error ? "Error" : typeof err,
          staticContextAvailable: Boolean(workingSetContext),
        })}`,
      );
      return staticContextEligible
        ? toPromptBuildResult(
            undefined,
            workingSetContext,
            intentContextEnabled,
          )
        : undefined;
    } finally {
      if (
        runId &&
        pendingNative &&
        --pendingNative.invocations === 0 &&
        pendingNativeRuns.get(runId) === pendingNative
      ) {
        pendingNativeRuns.delete(runId);
        const association = turnAssociations.resolve(runId);
        if (association) {
          promotePendingAttempts(pendingNative, association);
        } else {
          for (const settlement of pendingNative.settlements.values())
            turnAssociations.markRunSettled(runId, settlement);
        }
      }
      if (request) promptExecutions.releaseRequest(request);
    }
  }

  async function prepareSkillRoutingTurnContext(
    contributorRequest: TurnContextRequest,
  ): Promise<TurnContextContribution | undefined> {
    const { run, sessionId, prompt, messages, budgetMs, signal } =
      contributorRequest;
    signal.throwIfAborted();
    promptExecutions.assertActive();
    refreshLiveConfigFromRuntime();
    const refreshedConfig = config();
    if (refreshedConfig.routing.turnContextMode === "hook") return;
    const invocationSeq = ++nextPromptInvocationSeq;
    const ctx: PluginHookAgentContext = {
      ...run,
      sessionId,
      sessionKey: contributorRequest.sessionKey ?? run?.sessionKey,
      agentId: contributorRequest.agentId ?? run?.agentId,
      workspaceDir: contributorRequest.workspaceDir ?? run?.workspaceDir,
      modelId: contributorRequest.modelId,
      modelProviderId: contributorRequest.modelProviderId,
    };
    const event = {
      prompt,
      currentUserMessage: sanitizePromptInput(prompt),
      messages: [...messages],
    };
    const agentId = resolveStatusUpdateAgentId(ctx);
    if (
      !isEnabledForAgent(refreshedConfig, agentId) ||
      shouldSkipIntentAnalysis(ctx) ||
      isInternalUserTurn(event)
    )
      return;

    async function prepare(
      assertActive: () => void,
      contributorSignal: AbortSignal,
    ) {
      const runId = normalizeTurnAssociationKey(ctx.runId);
      const request = promptExecutions.claimRequest({
        agentId,
        sessionId,
        runId,
        legacyInput: runId ? undefined : event.currentUserMessage,
      });
      try {
        const assertRequestActive = (allowFinalized = false) => {
          assertActive();
          if (request)
            promptExecutions.assertRequestCurrent(request, allowFinalized);
        };
        const routing = await resolvePromptBuildIdentity(
          ctx,
          request,
          false,
          invocationSeq,
        );
        assertRequestActive();
        const ephemeralContext = await prepareDynamicRouting({
          event,
          ctx: { ...ctx, hookInvocation: { assertActive } },
          routing,
          refreshedConfig,
          assertRequestActive,
          contributorSignal,
        });
        return ephemeralContext ? { ephemeralContext } : undefined;
      } finally {
        if (request) promptExecutions.releaseRequest(request);
      }
    }

    return withPromptDeadline(
      Math.min(budgetMs, promptRoutingBudgetMs(refreshedConfig.routing)),
      () => promptExecutions.assertActive(),
      (assertActive, signal) =>
        promptExecutions.track(prepare(assertActive, signal)),
      signal,
    );
  }

  return { onBeforePromptBuild, prepareSkillRoutingTurnContext };
}
