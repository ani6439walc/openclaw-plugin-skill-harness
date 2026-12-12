import { formatErrorDiagnostic } from "./error-diagnostics.js";
import {
  definePluginEntry,
  logger,
  setApiLogger,
  type OpenClawConfig,
  type OpenClawPluginApi,
  type OpenClawPluginDefinition,
} from "./api.js";
import { readPluginConfig } from "./plugin-config.js";
import { resolveConfig } from "./config.js";
import { canonicalIdentity } from "./normalize.js";
import { SessionTracker } from "./session/index.js";
import { StatsAggregator } from "./stats/index.js";
import { IntentReviewLogWriter } from "./review/log-writer.js";
import {
  createIntentReviewScheduler,
  isReviewSessionActive,
} from "./review/scheduler.js";
import { getOrCreateTurnContextRegistry } from "./hooks/turn-context-registry.js";
import { TurnAssociationRegistry } from "./hooks/turn-associations.js";
import { createReviewToolRegistry } from "./review/tool-bindings.js";
import { createBackgroundRunner } from "./subagent-runtime.js";
import { createHookHandlers, type HookDeps } from "./hooks/index.js";
import { registerSkillTools, scanAvailableSkills } from "./skills/index.js";
import { ensureKnownRelationSources } from "./skills/relation-sources.js";
import {
  resolveOpenClawBundledSkillsDir,
  resolveSkillRoots,
} from "./skills/roots.js";
import { clearSkillIndexCache } from "./skills/indexer.js";
import { suppressNativeSkillsOnStartup } from "./skills/suppress-native.js";
import { createSkillQmdIndex } from "./qmd/skill-index.js";
import { activeAgentIdsFromConfig } from "./qmd/active-agents.js";
import * as fs from "node:fs";
import type { ResolvedSkillHarnessPluginConfig } from "./types.js";
import {
  resolvePluginDataRoot,
  resolveStateDirFromApi,
  sessionsDirPath,
} from "./file-utils.js";

import { MAX_PROMPT_HOOK_TIMEOUT_MS } from "./hooks/prompt-budget.js";

const PLUGIN_ID = "skill-harness";

export function initializePluginDataRoot({
  dataRoot,
}: {
  dataRoot: string;
  packageRoot?: string;
}): void {
  try {
    fs.mkdirSync(dataRoot, { recursive: true });
    fs.mkdirSync(sessionsDirPath(dataRoot), { recursive: true });
  } catch (err) {
    logger.warn(
      formatErrorDiagnostic("failed to create skill-harness data root", err),
    );
  }
}

export function extractConfiguredAgentIds(config?: OpenClawConfig): string[] {
  const ids: string[] = [];
  for (const agentId of Object.keys(config?.agents?.entries ?? {})) {
    const normalizedAgentId = canonicalIdentity(agentId);
    if (normalizedAgentId) {
      ids.push(normalizedAgentId);
    }
  }
  return ids;
}

export function createWorkingSetSkillsResolver(
  refreshLiveConfig: () => ResolvedSkillHarnessPluginConfig,
): (agentId: string) => Promise<string[]> {
  return async (agentId: string): Promise<string[]> => {
    try {
      const liveConfig = refreshLiveConfig();
      const normalized = canonicalIdentity(agentId);
      return (
        liveConfig.skills.workingSet.agents[normalized] ??
        liveConfig.skills.workingSet.defaults
      );
    } catch (error) {
      logger.warn(
        `failed to resolve live working-set skills ${JSON.stringify({
          errorType: error instanceof Error ? "Error" : typeof error,
          workingSetSkillCount: 0,
        })}`,
      );
      return [];
    }
  };
}

export function createPlugin(
  api: OpenClawPluginApi,
): OpenClawPluginDefinition & {
  register: NonNullable<OpenClawPluginDefinition["register"]>;
} {
  if (api.logger) {
    setApiLogger(api.logger);
  }
  const canAccessRuntime = api.registrationMode !== "cli-metadata";
  const getRuntimeConfig = (): OpenClawConfig | undefined => {
    if (!canAccessRuntime) return undefined;
    return api.runtime?.config?.current?.() as OpenClawConfig | undefined;
  };
  const getOpenClawConfig = (): OpenClawConfig | undefined =>
    getRuntimeConfig() ?? api.config;
  const runtimeConfigApi = new Proxy(api, {
    get(target, property, receiver) {
      if (property === "config") return getOpenClawConfig() ?? target.config;
      return Reflect.get(target, property, receiver);
    },
  });
  const registrationPluginConfig = {
    ...readPluginConfig(api.config, PLUGIN_ID),
    ...api.pluginConfig,
  };

  const resolveLiveConfig = (): ResolvedSkillHarnessPluginConfig => {
    const runtimeConfig = getRuntimeConfig();
    return resolveConfig(
      runtimeConfig
        ? (readPluginConfig(runtimeConfig, PLUGIN_ID) ?? {})
        : registrationPluginConfig,
      { openClawConfig: runtimeConfig ?? api.config },
    );
  };
  let config = resolveLiveConfig();

  return definePluginEntry({
    id: PLUGIN_ID,
    name: "Skill Harness",
    description:
      "Discovers relevant skills before replies and injects routing context via before_prompt_build hook.",
    register() {
      let syncContributor: (() => void) | undefined;
      const refreshLiveConfigFromRuntime =
        (): ResolvedSkillHarnessPluginConfig => {
          config = resolveLiveConfig();
          syncContributor?.();
          return config;
        };

      const getWorkingSetSkills = createWorkingSetSkillsResolver(
        refreshLiveConfigFromRuntime,
      );

      const stateDir = resolveStateDirFromApi(
        canAccessRuntime ? api : undefined,
        process.env,
      );
      const dataRoot = resolvePluginDataRoot(stateDir, PLUGIN_ID);
      initializePluginDataRoot({ dataRoot });

      const ownsBackgroundWork =
        api.registrationMode === undefined || api.registrationMode === "full";
      let disposed = false;
      const backgroundAbortController = new AbortController();
      let refreshTimer: ReturnType<typeof setTimeout> | undefined;
      const runInBackgroundContext = createBackgroundRunner(api.lifecycle);
      const backgroundWork = new Set<Promise<void>>();
      const runBackgroundTask = (run: () => Promise<void>): Promise<void> => {
        if (disposed) return Promise.resolve();
        let work: Promise<void>;
        try {
          work = runInBackgroundContext(run);
        } catch (error) {
          work = Promise.reject(error);
        }
        const settled = work
          .catch((error: unknown) => {
            if (!disposed) {
              logger.warn(
                `plugin background task failed ${JSON.stringify({
                  errorType: error instanceof Error ? "Error" : typeof error,
                })}`,
              );
            }
          })
          .finally(() => backgroundWork.delete(settled));
        backgroundWork.add(settled);
        return settled;
      };
      let bundledSkillsProbe: Promise<string | undefined | null> | undefined;
      const getNativeBundledSkillsDir = () =>
        (bundledSkillsProbe ??= resolveOpenClawBundledSkillsDir().catch(
          (error: unknown) => {
            bundledSkillsProbe = undefined;
            logger.warn(
              formatErrorDiagnostic(
                "bundled OpenClaw skill root probe failed",
                error,
              ),
            );
            return null;
          },
        ));
      const activeAgentIds = (): string[] | undefined => {
        try {
          return activeAgentIdsFromConfig(
            getRuntimeConfig(),
            Object.keys(config.skills.workingSet.agents),
          );
        } catch {
          return undefined;
        }
      };
      const qmdSkillIndex = createSkillQmdIndex({
        dataRoot,
        readOnly: !ownsBackgroundWork,
        runInBackgroundContext,
        activeAgentIds,
        config: () => {
          refreshLiveConfigFromRuntime();
          return { qmd: config.qmd, skills: config.skills };
        },
      });
      const tracker = SessionTracker.create(dataRoot);
      const statsAggregator = StatsAggregator.create(dataRoot);
      const reviewLogWriter = new IntentReviewLogWriter(dataRoot);
      const reviewToolRegistry = createReviewToolRegistry();

      const knownAgentIds = new Set<string>(["main"]);
      const collectKnownAgentIds = () => {
        const currentAgentIds = activeAgentIds();
        if (currentAgentIds) return currentAgentIds;
        for (const id of extractConfiguredAgentIds(api.config)) {
          knownAgentIds.add(id);
        }
        for (const agentId of Object.keys(config.skills.workingSet.agents)) {
          knownAgentIds.add(agentId);
        }
        return knownAgentIds;
      };

      const scheduleSkillSearchIndex = (agentId: string, automatic = false) => {
        if (disposed || !ownsBackgroundWork) return Promise.resolve();
        const normalizedAgentId = canonicalIdentity(agentId);
        if (!normalizedAgentId || normalizedAgentId === "defaults") {
          return Promise.resolve();
        }
        knownAgentIds.add(normalizedAgentId);
        return runBackgroundTask(async () => {
          try {
            const resolvedNativeBundledSkillsDir =
              await getNativeBundledSkillsDir();
            if (disposed) return;
            if (
              automatic &&
              activeAgentIds()?.includes(normalizedAgentId) === false
            )
              return;
            const { skills, complete } = await scanAvailableSkills({
              api: runtimeConfigApi,
              usageStats: {},
              agentId: normalizedAgentId,
              nativeBundledSkillsDir: resolvedNativeBundledSkillsDir,
              sharedRoots: config.skills.sharedRoots,
            });
            if (disposed || !complete) return;
            if (
              automatic &&
              activeAgentIds()?.includes(normalizedAgentId) === false
            )
              return;
            const skillRoots = resolveSkillRoots({
              api: runtimeConfigApi,
              agentId: normalizedAgentId,
              nativeBundledSkillsDir: resolvedNativeBundledSkillsDir,
              sharedRoots: config.skills.sharedRoots,
            });
            if (skills.length > 0 && skillRoots.length > 0) {
              await ensureKnownRelationSources({
                dataRoot,
                skills,
                roots: skillRoots,
                signal: backgroundAbortController.signal,
              }).catch((error: unknown) => {
                if (!disposed && !backgroundAbortController.signal.aborted) {
                  logger.warn(
                    formatErrorDiagnostic(
                      "failed to auto-register relation sources",
                      error,
                    ),
                  );
                }
              });
              if (disposed || backgroundAbortController.signal.aborted) return;
            }
            qmdSkillIndex.schedule(normalizedAgentId, {
              skills,
              sourceRoots: skillRoots.map((root) => root.path),
            });
          } catch (error: unknown) {
            logger.warn(
              `failed to schedule qmd skill search index ${JSON.stringify({
                errorType: error instanceof Error ? "Error" : typeof error,
                scheduled: false,
              })}`,
            );
          }
        });
      };

      const refreshSkillIndex = async () => {
        if (disposed || !ownsBackgroundWork) return;
        refreshLiveConfigFromRuntime();
        await Promise.all([
          ...Array.from(collectKnownAgentIds(), (agentId) =>
            scheduleSkillSearchIndex(agentId, true),
          ),
          qmdSkillIndex.maintenance?.(),
        ]);
      };

      const scheduleQmdIndexRefresh = () => {
        if (disposed || !ownsBackgroundWork) return;
        const intervalSeconds = config.qmd.indexRefreshIntervalSeconds;
        if (intervalSeconds <= 0) return;
        refreshTimer = runInBackgroundContext(() =>
          setTimeout(() => {
            refreshTimer = undefined;
            return runBackgroundTask(async () => {
              try {
                await refreshSkillIndex();
              } finally {
                scheduleQmdIndexRefresh();
              }
            });
          }, intervalSeconds * 1_000),
        );
        refreshTimer.unref();
      };

      const turnAssociations = new TurnAssociationRegistry();
      const reviewScheduler = createIntentReviewScheduler({
        isSystemActive: (candidate) =>
          isReviewSessionActive(turnAssociations, candidate),
        signal: api.lifecycle?.signal,
        runInBackgroundContext,
      });
      let unregisterContributor: (() => void) | undefined;
      let stopPromptWork: (() => Promise<void>) | undefined;
      let stopping: Promise<void> | undefined;
      const stopBackgroundWork = (): Promise<void> => {
        if (stopping) return stopping;
        disposed = true;
        qmdSkillIndex.stopAdmission();
        unregisterContributor?.();
        unregisterContributor = undefined;
        if (!backgroundAbortController.signal.aborted) {
          backgroundAbortController.abort(
            api.lifecycle?.signal?.aborted
              ? api.lifecycle.signal.reason
              : undefined,
          );
        }
        api.lifecycle?.signal?.removeEventListener("abort", onLifecycleAbort);
        if (refreshTimer !== undefined) {
          clearTimeout(refreshTimer);
          refreshTimer = undefined;
        }
        // Close admission and abort synchronously before waiting on background work.
        const promptDrain = stopPromptWork?.();
        const reviewToolsDrain = reviewToolRegistry.close();
        stopping = (async () => {
          await Promise.all([
            promptDrain,
            reviewToolsDrain,
            reviewScheduler.dispose(),
            ...backgroundWork,
          ]);
          tracker.dispose();
          clearSkillIndexCache();
          await qmdSkillIndex.close();
        })();
        return stopping;
      };
      const onLifecycleAbort = () => {
        void stopBackgroundWork().catch(() => {
          logger.warn("failed to stop plugin background resources");
        });
      };
      api.lifecycle?.onDispose?.(stopBackgroundWork);
      if (api.lifecycle?.signal?.aborted) {
        onLifecycleAbort();
      } else {
        api.lifecycle?.signal?.addEventListener("abort", onLifecycleAbort, {
          once: true,
        });
      }

      const deps: HookDeps = {
        api: runtimeConfigApi,
        config: () => config,
        refreshLiveConfigFromRuntime,
        tracker,
        statsAggregator,
        reviewLogWriter,
        reviewToolRegistry,
        reviewScheduler,
        turnAssociations,
        getWorkingSetSkills,
        qmdSkillIndex,
        getNativeBundledSkillsDir,
        getSharedRoots: () => config.skills.sharedRoots,
        dataRoot,
      };

      const handlers = createHookHandlers(deps);
      syncContributor = () => {
        if (disposed || !ownsBackgroundWork) return;
        if (config.routing.turnContextMode === "hook") {
          unregisterContributor?.();
          unregisterContributor = undefined;
        } else if (!unregisterContributor) {
          unregisterContributor = getOrCreateTurnContextRegistry().register({
            id: PLUGIN_ID,
            priority: 20,
            prepareTurnContext: handlers.prepareSkillRoutingTurnContext,
          });
        }
      };
      stopPromptWork = handlers.disposePromptWork;
      // The lifecycle may already have aborted before hooks were installed.
      if (disposed) void stopPromptWork();

      refreshLiveConfigFromRuntime();
      void runBackgroundTask(refreshSkillIndex);
      scheduleQmdIndexRefresh();

      api.on("before_prompt_build", handlers.onBeforePromptBuild, {
        timeoutMs: MAX_PROMPT_HOOK_TIMEOUT_MS,
        priority: -1,
      });
      api.on("before_tool_call", handlers.onBeforeToolCall);
      api.on("after_tool_call", handlers.onAfterToolCall);
      api.on("tool_result_persist", handlers.onToolResultPersist);
      api.on("before_agent_finalize", handlers.onBeforeAgentFinalize);
      api.on("agent_end", handlers.onAgentEnd);
      api.agent?.events?.registerAgentEventSubscription?.({
        id: "skill-harness:lifecycle",
        streams: ["lifecycle"],
        phases: ["end", "error"],
        handle: handlers.onAgentLifecycleEvent,
      });
      api.on("session_end", handlers.onSessionEnd);
      api.on("gateway_stop", stopBackgroundWork);
      registerSkillTools(api, {
        reviewToolRegistry,
        qmdSkillIndex,
        scheduleSkillSearchIndex,
        getNativeBundledSkillsDir,
        getSharedRoots: () => config.skills.sharedRoots,
        getSearchConfig: () => refreshLiveConfigFromRuntime().skills.search,
      });

      if (
        ownsBackgroundWork &&
        (config.skills.suppressNativeSkillPrompt ||
          config.skills.suppressNativeExtraDirs)
      ) {
        void runBackgroundTask(async () => {
          const { skills } = refreshLiveConfigFromRuntime();
          await suppressNativeSkillsOnStartup({
            api: runtimeConfigApi,
            suppressNativeSkillPrompt: skills.suppressNativeSkillPrompt,
            suppressNativeExtraDirs: skills.suppressNativeExtraDirs,
          });
        });
      }
    },
  });
}
