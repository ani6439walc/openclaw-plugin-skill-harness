import { packageRoot } from "../file-utils.js";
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
import { createTurnFinalization } from "./turn-finalization.js";
import { createPromptHooks } from "./prompt-hooks.js";
import type { PendingNativeRun } from "./pending-native-run.js";

export type { HookDeps } from "./types.js";
export { formatConversationExpansionContext } from "../skills/search.js";

export function createHookHandlers(deps: HookDeps) {
  const dataRoot = deps.dataRoot ?? packageRoot;
  const tracker = deps.tracker ?? SessionTracker.create(dataRoot);
  const statsAggregator =
    deps.statsAggregator ?? StatsAggregator.create(dataRoot);
  const turnAssociations =
    deps.turnAssociations ?? new TurnAssociationRegistry();
  const resolveAssociatedTurn = createTurnResolver(turnAssociations);
  const toolFallbacks = deps.toolFallbacks ?? new ToolFallbackRegistry();
  const tools = createToolLifecycle(
    tracker,
    resolveAssociatedTurn,
    toolFallbacks,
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

  async function onSessionEnd(
    _event: PluginHookSessionEndEvent,
    ctx: PluginHookSessionContext,
  ) {
    promptExecutions.removeSession(ctx.sessionId);
    turnAssociations.removeSession(ctx.sessionId);
    tools.removeSession(ctx.sessionId);
    finalization.removeSession(ctx.sessionId);
    for (const [runId, pending] of pendingNativeRuns) {
      if (pending.sessionId === ctx.sessionId) pendingNativeRuns.delete(runId);
    }
    const checkpoint = await tracker.checkpointToolData(
      ctx.sessionId,
      SESSION_CHECKPOINT_WAIT_MS,
    );
    if (checkpoint === "persisted") {
      tracker.cleanup(ctx.sessionId, { deleteFile: false });
    }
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
    async disposePromptWork() {
      await promptExecutions.dispose();
      pendingNativeRuns.clear();
      tools.dispose();
    },
  };
}
