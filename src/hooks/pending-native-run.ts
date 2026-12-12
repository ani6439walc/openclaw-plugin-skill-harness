import type { AgentLifecycleEvent, AttemptContext } from "./types.js";
import {
  canUpdateSessionKey,
  normalizeTurnAssociationKey,
  SESSION_KEY_PRIORITY,
  type SessionKeyVersion,
  type TurnAssociation,
} from "./turn-associations.js";

import { type PromptRequestOwner } from "./prompt-executions.js";

export interface ObservedAttempt {
  sequence: number;
  result?: string;
  error?: string;
  success: boolean;
  ctx: AttemptContext;
}

export interface PendingNativeRun extends SessionKeyVersion {
  owner: object;
  request?: PromptRequestOwner<string | undefined>;
  sessionId?: string;
  sessionKey?: string;
  invocations: number;
  attempts: Map<string, ObservedAttempt>;
  settlements: Map<string, AgentLifecycleEvent>;
}

export const maxPendingCallbacksPerRun = 8;

export function updatePendingSessionKey(
  pending: PendingNativeRun | undefined,
  sessionKey: string | undefined,
  version: SessionKeyVersion,
): void {
  const normalized = normalizeTurnAssociationKey(sessionKey);
  if (!pending || !normalized) return;
  if (!pending.sessionKey || canUpdateSessionKey(pending, version)) {
    pending.sessionKey = normalized;
    pending.sessionKeyPriority = version.sessionKeyPriority;
    pending.sessionKeySeq = version.sessionKeySeq;
  }
}

export function getPendingEffectiveSessionKey(
  pending: PendingNativeRun | undefined,
): string | undefined {
  if (!pending) return;
  const request = pending.request;
  const sharedHostKey =
    request?.sessionKeyPriority === SESSION_KEY_PRIORITY.host
      ? normalizeTurnAssociationKey(request.resolvedSessionKey)
      : undefined;
  const localKey = pending.sessionKey;
  if (
    request &&
    sharedHostKey &&
    (!localKey || canUpdateSessionKey(pending, request))
  )
    return sharedHostKey;
  return localKey;
}

export function evictUnverifiedKey<T>(
  callbacks: Map<string, T>,
  verifiedSlot: string | undefined,
): boolean {
  for (const slot of callbacks.keys()) {
    if (slot && slot !== verifiedSlot) return callbacks.delete(slot);
  }
  return false;
}

export function matchPendingCallback<T>(
  callbacks: Map<string, T>,
  association: TurnAssociation,
  getSessionId: (callback: T) => string | undefined,
): T | undefined {
  for (const key of [association.sessionKey, ""]) {
    if (key === undefined) continue;
    const callback = callbacks.get(key);
    if (!callback) continue;
    const sessionId = getSessionId(callback);
    if (
      sessionId === association.sessionId ||
      (sessionId === undefined && key !== "")
    )
      return callback;
  }
}
