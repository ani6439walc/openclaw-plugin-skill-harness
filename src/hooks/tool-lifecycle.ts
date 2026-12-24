import { logger } from "../api.js";
import { SessionTracker, extractSkillInfo } from "../session/index.js";
import type {
  PendingToolCall,
  PluginHookAfterToolCallEvent,
  PluginHookAgentContext,
  PluginHookBeforeAgentFinalizeEvent,
  PluginHookBeforeAgentFinalizeResult,
  PluginHookBeforeToolCallEvent,
  PluginHookToolContext,
  PluginHookToolResultPersistContext,
  PluginHookToolResultPersistEvent,
} from "./types.js";
import { type TurnAssociation } from "./turn-associations.js";
import {
  sanitizeToolParamsForReview,
  type SkillRecord,
} from "../session/tracker.js";
import { ToolFallbackRegistry } from "./tool-fallback-registry.js";
import {
  isToolResultError,
  resolveToolCallKey,
  resolveToolResultText,
} from "./tool-tracking.js";

import type { createTurnResolver } from "./resolve-associated-turn.js";

export type SkillPathResolver = (
  agentId: string,
  skillName: string,
) => Promise<string | undefined>;

export function createToolLifecycle(
  tracker: SessionTracker,
  resolveAssociatedTurn: ReturnType<typeof createTurnResolver>,
  toolFallbacks: ToolFallbackRegistry,
  resolveSkillPath?: SkillPathResolver,
) {
  const pendingToolCalls = new Map<string, PendingToolCall>();
  const maxPendingToolCalls = 4096;
  const recordedToolCalls = new Map<string, string>();
  const maxRecordedToolCalls = 4096;

  async function enrichSkillPath(
    skill: SkillRecord | undefined,
    agentId: string | undefined,
  ): Promise<SkillRecord | undefined> {
    if (!skill || skill.path || !resolveSkillPath || !agentId) return skill;
    try {
      const resolved = await resolveSkillPath(agentId, skill.name);
      return resolved ? { ...skill, path: resolved } : skill;
    } catch {
      return skill;
    }
  }

  function rememberToolCall(key: string, sessionId: string): void {
    recordedToolCalls.set(key, sessionId);
    if (recordedToolCalls.size > maxRecordedToolCalls) {
      const oldest = recordedToolCalls.keys().next().value;
      if (oldest !== undefined) recordedToolCalls.delete(oldest);
    }
  }
  async function onAfterToolCall(
    event: PluginHookAfterToolCallEvent,
    ctx: {
      sessionId?: string;
      agentId?: string;
      sessionKey?: string;
      runId?: string;
    },
  ): Promise<void> {
    const toolCallKey = resolveToolCallKey({
      toolCallId: event.toolCallId,
      runId: event.runId,
      sessionId: ctx.sessionId,
      sessionKey: ctx.sessionKey,
    });
    if (toolCallKey && recordedToolCalls.has(toolCallKey)) {
      recordedToolCalls.delete(toolCallKey);
      pendingToolCalls.delete(toolCallKey);
      return;
    }
    const association = resolveAssociatedTurn({
      eventRunId: event.runId,
      contextRunId: ctx.runId,
      sessionId: ctx.sessionId,
      sessionKey: ctx.sessionKey,
    });
    if (!association) return;
    const failed =
      event.error !== undefined ||
      isToolResultError(event.result, event.toolName);
    const output = event.error ?? event.result ?? "";
    const outputStr =
      typeof output === "string" ? output : resolveToolResultText(output);
    const truncatedOutput = outputStr.slice(0, 200);
    const extractedSkill = failed
      ? undefined
      : extractSkillInfo(
          event.toolName,
          event.params,
          event.toolName === "skill_view" ? event.result : outputStr,
        );
    const skillUsed = await enrichSkillPath(
      extractedSkill,
      ctx.agentId ?? tracker.getAgentId?.(association.sessionId),
    );

    const merged = await tracker.mergeTurnAndPersist({
      sessionId: association.sessionId,
      expectedTurnKey: association.turnKey,
      maxWaitMs: 0,
      bufferToolCalls: true,
      data: {
        toolCalls: [
          {
            toolCallId: event.toolCallId,
            name: event.toolName,
            params: sanitizeToolParamsForReview(event.params) ?? {},
            result: failed ? undefined : truncatedOutput,
            error: failed ? truncatedOutput : undefined,
            success: !failed,
            durationMs: event.durationMs,
          },
        ],
        skillsUsed: skillUsed ? [skillUsed] : undefined,
      },
    });
    if (toolCallKey && merged === "applied") {
      rememberToolCall(toolCallKey, association.sessionId);
      pendingToolCalls.delete(toolCallKey);
      toolFallbacks.delete(toolCallKey);
    }
  }

  async function onBeforeToolCall(
    event: PluginHookBeforeToolCallEvent,
    ctx: PluginHookToolContext,
  ): Promise<void> {
    const toolCallKey = resolveToolCallKey({
      toolCallId: event.toolCallId,
      runId: event.runId ?? ctx.runId,
      sessionId: ctx.sessionId,
      sessionKey: ctx.sessionKey,
    });
    const association = resolveAssociatedTurn({
      eventRunId: event.runId,
      contextRunId: ctx.runId,
      sessionId: ctx.sessionId,
      sessionKey: ctx.sessionKey,
    });
    if (!association || !toolCallKey) return;
    pendingToolCalls.delete(toolCallKey);
    pendingToolCalls.set(toolCallKey, {
      name: event.toolName,
      params: sanitizeToolParamsForReview(event.params) ?? {},
      association,
    });
    if (pendingToolCalls.size > maxPendingToolCalls) {
      const oldest = pendingToolCalls.keys().next();
      if (!oldest.done) pendingToolCalls.delete(oldest.value);
    }
  }

  function onToolResultPersist(
    event: PluginHookToolResultPersistEvent,
    ctx: PluginHookToolResultPersistContext,
  ): void {
    const toolCallKey = resolveToolCallKey({
      toolCallId: event.toolCallId ?? ctx.toolCallId,
      sessionKey: ctx.sessionKey,
    });
    if (!toolCallKey || recordedToolCalls.has(toolCallKey)) return;
    const pending = toolCallKey ? pendingToolCalls.get(toolCallKey) : undefined;
    const toolName = event.toolName ?? ctx.toolName ?? pending?.name;
    if (!toolName || !pending) return;
    pendingToolCalls.delete(toolCallKey);
    pendingToolCalls.set(toolCallKey, pending);

    const outputStr = resolveToolResultText(event.message);
    const truncatedOutput = outputStr.slice(0, 200);
    const failed = isToolResultError(event.message, toolName);
    const error = failed ? truncatedOutput : undefined;
    const params = pending?.params ?? {};
    const skillUsed = failed
      ? undefined
      : extractSkillInfo(
          toolName,
          params,
          toolName === "skill_view" ? event.message : outputStr,
        );
    const staged = toolFallbacks.stage(toolCallKey, {
      association: pending.association,
      skillUsed,
      fallback: {
        toolCallId: toolCallKey,
        name: toolName,
        params: sanitizeToolParamsForReview(params) ?? {},
        result: failed ? undefined : truncatedOutput,
        error,
        success: !failed,
      },
    });
    if (staged === "full" || staged === "ambiguous") {
      logger.warn(
        `discarded persisted tool fallback ${JSON.stringify({
          reason: staged,
        })}`,
      );
    }
  }

  async function onBeforeAgentFinalize(
    event: PluginHookBeforeAgentFinalizeEvent,
    ctx: PluginHookAgentContext,
  ): Promise<PluginHookBeforeAgentFinalizeResult | void> {
    const eventRunId = event.runId?.trim();
    const association = resolveAssociatedTurn({
      eventRunId,
      contextRunId: ctx.runId,
      sessionId: event.sessionId ?? ctx.sessionId,
      sessionKey: ctx.sessionKey,
    });
    if (association) await flushToolFallbacks(association, ctx.agentId);
  }

  function rememberFlushedToolCall(
    toolCallId: string,
    sessionId: string,
  ): void {
    toolFallbacks.delete(toolCallId);
    pendingToolCalls.delete(toolCallId);
    rememberToolCall(toolCallId, sessionId);
  }

  async function resolveStagedEntries(
    association: TurnAssociation,
    agentId?: string,
  ) {
    const entries = toolFallbacks.listForAssociation(association);
    const resolvedAgentId =
      agentId ?? tracker.getAgentId?.(association.sessionId);
    return Promise.all(
      entries.map(async ([toolCallId, entry]) => {
        const skillUsed = await enrichSkillPath(
          entry.skillUsed,
          resolvedAgentId,
        );
        return [
          toolCallId,
          skillUsed === entry.skillUsed ? entry : { ...entry, skillUsed },
        ] as const;
      }),
    );
  }

  async function flushToolFallbacks(
    association: TurnAssociation,
    agentId?: string,
  ): Promise<void> {
    const entries = await resolveStagedEntries(association, agentId);
    if (!entries.length) {
      await tracker.checkpointToolData?.(association.sessionId);
      return;
    }
    const skillsUsed = entries.flatMap(([, entry]) =>
      entry.skillUsed ? [entry.skillUsed] : [],
    );
    const merged = await tracker.mergeTurnAndPersist({
      sessionId: association.sessionId,
      expectedTurnKey: association.turnKey,
      maxWaitMs: 0,
      data: {
        toolCalls: entries.map(([, { fallback }]) => fallback),
        skillsUsed: skillsUsed.length ? skillsUsed : undefined,
      },
    });
    if (merged === "applied") {
      for (const [toolCallId] of entries)
        rememberFlushedToolCall(toolCallId, association.sessionId);
    }
  }

  function removeSession(sessionId: string): void {
    toolFallbacks.removeSession(sessionId);
    for (const [toolCallId, pending] of pendingToolCalls) {
      if (pending.association.sessionId === sessionId)
        pendingToolCalls.delete(toolCallId);
    }
    for (const [toolCallId, owner] of recordedToolCalls) {
      if (owner === sessionId) recordedToolCalls.delete(toolCallId);
    }
  }

  function dispose(): void {
    pendingToolCalls.clear();
    recordedToolCalls.clear();
    toolFallbacks.clear();
  }

  return {
    dispose,
    onBeforeToolCall,
    onAfterToolCall,
    onToolResultPersist,
    onBeforeAgentFinalize,
    flushToolFallbacks,
    resolveStagedEntries,
    rememberFlushedToolCall,
    removeSession,
  };
}
