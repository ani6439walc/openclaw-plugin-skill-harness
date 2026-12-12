import { afterEach, beforeEach, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OpenClawPluginApi } from "../api.js";
import { resolveConfig } from "../config.js";
import { createHookHandlers as createTestHookHandlers } from "./index.js";
import {
  SKILL_HARNESS_INTENT_CONTEXT,
  SKILL_HARNESS_SYSTEM_CONTEXT as BASE_SKILL_HARNESS_SYSTEM_CONTEXT,
} from "./system-context.js";
import { SessionTracker } from "../session/index.js";
import { StatsAggregator } from "../stats/index.js";

import { emitAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";
import { TurnAssociationRegistry } from "./turn-associations.js";

let cleanupRoot: string;
export let defaultTracker: SessionTracker;
export let defaultStatsAggregator: StatsAggregator;
const disposals = new Set<() => Promise<void>>();
beforeEach(() => {
  cleanupRoot = fs.mkdtempSync(path.join(os.tmpdir(), "skill-hooks-"));
  defaultTracker = SessionTracker.create(cleanupRoot);
  defaultStatsAggregator = StatsAggregator.create(cleanupRoot);
});
afterEach(async () => {
  await Promise.all([...disposals].map((dispose) => dispose()));
  disposals.clear();
  defaultTracker.dispose();
  fs.rmSync(cleanupRoot, { recursive: true, force: true });
});
export function createHookHandlers(
  deps: Parameters<typeof createTestHookHandlers>[0],
) {
  const handlers = createTestHookHandlers({
    tracker: defaultTracker,
    statsAggregator: defaultStatsAggregator,
    ...deps,
  });
  disposals.add(handlers.disposePromptWork);
  return handlers;
}

export const defaultCatalog = {
  get: () => [] as any[],
  load: () => 0,
};
export type IntentCatalogEntry = any;
export const emitHostAgentEvent = vi.mocked(emitAgentEvent);
export const SKILL_HARNESS_SYSTEM_CONTEXT = `${BASE_SKILL_HARNESS_SYSTEM_CONTEXT}\n\n${SKILL_HARNESS_INTENT_CONTEXT}`;

export function parseLogReceipt(
  receipt: readonly unknown[] | undefined,
): unknown[] {
  expect(receipt).toHaveLength(1);
  const message = receipt![0] as string;
  expect(typeof message).toBe("string");
  const jsonStart = message.indexOf(" {");
  expect(jsonStart).toBeGreaterThan(0);
  return [
    message.slice(0, jsonStart),
    JSON.parse(message.slice(jsonStart + 1)),
  ];
}

export function createHandlers(
  api: unknown = {},
  overrides: Record<string, unknown> = {},
) {
  return createHookHandlers({
    api: api as OpenClawPluginApi,
    config: () => resolveConfig({}),
    refreshLiveConfigFromRuntime: () => undefined,
    ...overrides,
  } as never);
}

export async function completeAgentTurn(
  handlers: ReturnType<typeof createHookHandlers>,
  event: Parameters<typeof handlers.onAgentEnd>[0],
  ctx: Parameters<typeof handlers.onAgentEnd>[1],
) {
  await handlers.onAgentEnd(event, ctx);
  await handlers.onAgentLifecycleEvent({
    stream: "lifecycle",
    seq: 1,
    ts: Date.now(),
    runId: event.runId ?? ctx.runId ?? "settled-run",
    sessionId: ctx.sessionId,
    sessionKey: ctx.sessionKey,
    data: { phase: "end", executionSettled: true },
  });
}

export function createMockReviewScheduler() {
  let runner:
    ((candidate: any, signal: AbortSignal) => Promise<void>) | undefined;
  const schedule = vi.fn((_candidate: any) => true);
  return {
    schedule,
    setRunner: vi.fn((r: any) => {
      runner = r;
    }),
    setOnDiscard: vi.fn(),
    flush: async (callIndex?: number) => {
      const call =
        callIndex !== undefined
          ? schedule.mock.calls[callIndex]?.[0]
          : schedule.mock.calls.at(-1)?.[0];
      if (call && runner) {
        await runner(call, new AbortController().signal);
      }
    },
  };
}

export function bindAssociation(
  registry: TurnAssociationRegistry,
  params: {
    sessionId: string;
    turnKey: string;
    runId?: string;
    sessionKey?: string;
  },
) {
  const reservation = params.runId
    ? registry.reserve(params.runId)
    : registry.reserveAnonymous();
  if (reservation.status !== "reserved") throw new Error("reservation failed");
  const association = {
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    turnKey: params.turnKey,
  };
  if (params.runId) {
    registry.bind(reservation.token, params.runId, association);
  } else {
    registry.bindAnonymous(reservation.token, association);
  }
}

export function seedAssociation(
  sessionId = "session-1",
  turnKey = "run-1",
  runId?: string,
  sessionKey?: string,
) {
  const registry = new TurnAssociationRegistry();
  bindAssociation(registry, { sessionId, sessionKey, turnKey, runId });
  return registry;
}

export function mockExactTurnMerge() {
  const record = vi.fn();
  const merge = vi
    .spyOn(defaultTracker, "mergeTurnAndPersist")
    .mockImplementation(({ sessionId, data }) => {
      record(sessionId, { current: data });
      return Promise.resolve("applied");
    });
  return { merge, record };
}

export function createExactTurnToolHarness(
  params: {
    sessionId?: string;
    turnKey?: string;
    sessionKey?: string;
    api?: Partial<OpenClawPluginApi>;
  } = {},
) {
  const sessionId = params.sessionId ?? "session-1";
  const turnKey = params.turnKey ?? "run-1";
  const sessionKey = params.sessionKey;
  const turnAssociations = seedAssociation(
    sessionId,
    turnKey,
    undefined,
    sessionKey,
  );
  const { merge, record } = mockExactTurnMerge();
  return {
    handlers: createHandlers(params.api ?? {}, { turnAssociations }),
    merge,
    record,
    sessionId,
    turnKey,
  };
}

export function createFinalizedTurnHarness(
  state: any,
  params: {
    sessionId?: string;
    turnKey?: string;
    sessionKey?: string;
    api?: Partial<OpenClawPluginApi>;
    deps?: Record<string, unknown>;
  } = {},
) {
  const sessionId = params.sessionId ?? "session-1";
  const turnKey = params.turnKey ?? "run-1";
  const sessionKey = params.sessionKey;
  const turnAssociations = seedAssociation(
    sessionId,
    turnKey,
    undefined,
    sessionKey,
  );
  const finalizeTurn = vi
    .spyOn(defaultTracker, "finalizeTurnFromAgentEnd")
    .mockResolvedValue("applied");
  const getTurnState = vi
    .spyOn(defaultTracker, "getTurnState")
    .mockImplementation((candidateSessionId, candidateTurnKey) =>
      candidateSessionId === sessionId && candidateTurnKey === turnKey
        ? state
        : undefined,
    );
  return {
    handlers: createHandlers(params.api ?? {}, {
      ...params.deps,
      turnAssociations,
    }),
    finalizeTurn,
    getTurnState,
    sessionId,
    sessionKey,
    turnKey,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  emitHostAgentEvent.mockReset();
});
