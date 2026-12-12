import type {
  TurnAssociation,
  TurnAssociationRegistry,
} from "./turn-associations.js";

export function createTurnResolver(turnAssociations: TurnAssociationRegistry) {
  function resolveAssociatedTurn(params: {
    eventRunId?: string;
    contextRunId?: string;
    sessionId?: string;
    sessionKey?: string;
  }): TurnAssociation | undefined {
    const eventRunId = params.eventRunId?.trim();
    const contextRunId = params.contextRunId?.trim();
    if (eventRunId && contextRunId && eventRunId !== contextRunId) return;
    const runId = eventRunId || contextRunId;
    const sessionKey = params.sessionKey?.trim();
    const sessionIdentity = params.sessionId ?? sessionKey;
    const unseenRun =
      runId && !turnAssociations.hasRun(runId) ? runId : undefined;
    const association = runId
      ? !unseenRun
        ? turnAssociations.resolve(runId)
        : turnAssociations.unknownRunFallbackEnabled
          ? turnAssociations.resolveAnonymousSession(sessionIdentity)
          : undefined
      : turnAssociations.resolveSession(sessionIdentity);
    if (!association) return;
    if (
      (params.sessionId &&
        association.sessionId !== params.sessionId &&
        association.sessionKey !== params.sessionId) ||
      (sessionKey &&
        association.sessionKey !== sessionKey &&
        association.sessionId !== sessionKey)
    ) {
      return;
    }
    if (unseenRun && !turnAssociations.pinAnonymousRun(unseenRun, association))
      return;
    return association;
  }

  return resolveAssociatedTurn;
}
