import { logger } from "../api.js";
import { formatErrorDiagnostic } from "../error-diagnostics.js";
import { packageRoot } from "../file-utils.js";
import { createBackgroundRunner } from "../subagent-runtime.js";
import { SessionTracker } from "../session/index.js";
import { SESSION_CHECKPOINT_WAIT_MS } from "../session/tracker.js";
import { StatsAggregator } from "../stats/index.js";
import type {
  HookDeps,
  PluginHookSessionContext,
  PluginHookSessionEndEvent,
} from "./types.js";
import { PromptExecutions } from "./prompt-executions.js";
import { TurnAssociationRegistry } from "./turn-associations.js";
import { ToolFallbackRegistry } from "./tool-fallback-registry.js";
import { createTurnResolver } from "./resolve-associated-turn.js";
import { createToolLifecycle } from "./tool-lifecycle.js";
import { findAvailableSkill } from "../skills/indexer.js";
import { createTurnFinalization } from "./turn-finalization.js";
import { createPromptHooks } from "./prompt-hooks.js";
import type { PendingNativeRun } from "./pending-native-run.js";

export type { HookDeps } from "./types.js";
export { formatConversationExpansionContext } from "../skills/search.js";

const MAX_SESSION_CHECKPOINT_RETRIES = 3;

type ClosingSession = {
  retries: number;
  timer?: ReturnType<typeof setTimeout>;
  work?: Promise<void>;
};

export function createHookHandlers(deps: HookDeps) {
  const dataRoot = deps.dataRoot ?? packageRoot;
  const tracker = deps.tracker ?? SessionTracker.create(dataRoot);
  const statsAggregator =
    deps.statsAggregator ?? StatsAggregator.create(dataRoot);
  const turnAssociations =
    deps.turnAssociations ?? new TurnAssociationRegistry();
  const resolveAssociatedTurn = createTurnResolver(turnAssociations);
  const toolFallbacks = deps.toolFallbacks ?? new ToolFallbackRegistry();
  const resolveSkillPath = async (
    agentId: string,
    skillName: string,
  ): Promise<string | undefined> => {
    const normalized = skillName.trim().toLowerCase();
    if (!normalized) return;
    if (deps.reviewSkillResolver) {
      const skills = await deps.reviewSkillResolver({
        api: deps.api,
        agentId,
        bundledSkillsDir: deps.bundledSkillsDir,
        nativeBundledSkillsDir: await deps.getNativeBundledSkillsDir?.(),
        sharedRoots: deps.getSharedRoots?.(),
        usageStats: {},
      });
      return skills.find((skill) => skill.name.toLowerCase() === normalized)
        ?.location;
    }
    if (
      typeof deps.api.runtime?.agent?.resolveAgentWorkspaceDir !== "function"
    ) {
      return;
    }
    const found = await findAvailableSkill({
      api: deps.api,
      agentId,
      name: skillName,
      bundledSkillsDir: deps.bundledSkillsDir,
      nativeBundledSkillsDir: await deps.getNativeBundledSkillsDir?.(),
      sharedRoots: deps.getSharedRoots?.(),
    });
    return found?.location;
  };
  const tools = createToolLifecycle(
    tracker,
    resolveAssociatedTurn,
    toolFallbacks,
    resolveSkillPath,
  );
  const promptExecutions = new PromptExecutions<string | undefined>(
    deps.api.lifecycle?.signal,
  );
  // Only admitted native fences can stage events while waiting for a bind.
  const pendingNativeRuns = new Map<string, PendingNativeRun>();
  const finalization = createTurnFinalization({
    deps,
    tracker,
    statsAggregator,
    turnAssociations,
    resolveAssociatedTurn,
    toolFallbacks,
    tools,
    promptExecutions,
    pendingNativeRuns,
  });
  const promptHooks = createPromptHooks({
    deps,
    tracker,
    turnAssociations,
    promptExecutions,
    pendingNativeRuns,
    finalization,
    toolFallbacks,
  });

  const runInBackgroundContext = createBackgroundRunner(deps.api.lifecycle);
  const closingSessions = new Map<string, ClosingSession>();
  let disposal: Promise<void> | undefined;

  async function checkpointClosedSession(
    sessionId: string,
    closing: ClosingSession,
  ): Promise<void> {
    const checkpoint = await tracker.checkpointToolData(
      sessionId,
      SESSION_CHECKPOINT_WAIT_MS,
    );
    if (checkpoint === "persisted") {
      tracker.cleanup(sessionId, { deleteFile: false });
      closingSessions.delete(sessionId);
      return;
    }
    if (
      disposal ||
      checkpoint !== "lock-busy" ||
      closing.retries >= MAX_SESSION_CHECKPOINT_RETRIES
    )
      return;

    closing.retries++;
    const reportRetryFailure = (error: unknown) => {
      logger.warn(
        formatErrorDiagnostic("failed to retry session tool checkpoint", error),
      );
    };
    try {
      closing.timer = runInBackgroundContext(() =>
        setTimeout(() => {
          closing.timer = undefined;
          if (disposal) return;
          try {
            closing.work = runInBackgroundContext(() =>
              checkpointClosedSession(sessionId, closing),
            ).catch(reportRetryFailure);
            return closing.work;
          } catch (error) {
            reportRetryFailure(error);
          }
        }, SESSION_CHECKPOINT_WAIT_MS),
      );
      closing.timer.unref();
    } catch (error) {
      reportRetryFailure(error);
    }
  }

  async function onSessionEnd(
    _event: PluginHookSessionEndEvent,
    ctx: PluginHookSessionContext,
  ) {
    if (disposal || closingSessions.has(ctx.sessionId)) return;
    promptExecutions.removeSession(ctx.sessionId);
    turnAssociations.removeSession(ctx.sessionId);
    tools.removeSession(ctx.sessionId);
    finalization.removeSession(ctx.sessionId);
    for (const [runId, pending] of pendingNativeRuns) {
      if (pending.sessionId === ctx.sessionId) pendingNativeRuns.delete(runId);
    }
    const closing: ClosingSession = { retries: 0 };
    closingSessions.set(ctx.sessionId, closing);
    closing.work = checkpointClosedSession(ctx.sessionId, closing);
    await closing.work;
    tracker.cleanupExpired();
  }

  return {
    ...promptHooks,
    onBeforeToolCall: tools.onBeforeToolCall,
    onAfterToolCall: tools.onAfterToolCall,
    onToolResultPersist: tools.onToolResultPersist,
    onBeforeAgentFinalize: tools.onBeforeAgentFinalize,
    onAgentEnd: finalization.onAgentEnd,
    onAgentLifecycleEvent: finalization.onAgentLifecycleEvent,
    reviewScheduler: finalization.reviewScheduler,
    onSessionEnd,
    disposePromptWork() {
      if (disposal) return disposal;
      for (const closing of closingSessions.values()) {
        clearTimeout(closing.timer);
        closing.timer = undefined;
      }
      disposal = (async () => {
        await promptExecutions.dispose();
        pendingNativeRuns.clear();
        tools.dispose();
        await Promise.all(
          [...closingSessions].map(async ([sessionId, closing]) => {
            await closing.work;
            if (closingSessions.has(sessionId)) {
              await checkpointClosedSession(sessionId, closing);
            }
          }),
        );
        if (closingSessions.size > 0) {
          logger.warn(
            `session tool evidence remained unflushed at shutdown (sessions=${closingSessions.size})`,
          );
          closingSessions.clear();
        }
      })();
      return disposal;
    },
  };
}
