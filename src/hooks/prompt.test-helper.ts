import fs from "node:fs";
import os from "node:os";
import { performance } from "node:perf_hooks";
import { setTimeout as realDelay } from "node:timers/promises";
import path from "node:path";
import { afterEach, expect, vi } from "vitest";
import type { OpenClawPluginApi } from "../api.js";
import { resolveConfig } from "../config.js";
import * as skillInventory from "../skills/index.js";
import * as relationGraph from "../skills/relation-graph.js";
import { StatsAggregator } from "../stats/index.js";
import { SessionTracker } from "../session/tracker.js";
import { createHookHandlers } from "./index.js";
import type { HookDeps } from "./types.js";
import { TurnAssociationRegistry } from "./turn-associations.js";

const roots: string[] = [];
const cleanup: Array<() => void> = [];
export const operations = new Set<Promise<unknown>>();
const disposals: Array<() => Promise<void>> = [];
export function track<T>(operation: Promise<T>): Promise<T> {
  operations.add(operation);
  void operation.then(
    () => operations.delete(operation),
    () => operations.delete(operation),
  );
  return operation;
}
export async function settleFixture() {
  cleanup.splice(0).forEach((release) => release());
  await until(() => operations.size === 0);
}
afterEach(async () => {
  // Release gates and drain handlers before resetting mocks or removing files.
  await settleFixture();
  await Promise.all(disposals.splice(0).map((dispose) => dispose()));
  if (vi.isFakeTimers()) expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  roots
    .splice(0)
    .forEach((root) => fs.rmSync(root, { recursive: true, force: true }));
});
export const ctx = {
  agentId: "main",
  sessionId: "session",
  sessionKey: "agent:main:main",
  runId: "turn",
  trigger: "user",
  messageProvider: "webchat",
};
export const event = {
  prompt: "fixture",
  messages: [{ role: "user", content: "fixture" }],
};
export const selected = {
  skills: ["fixture"],
  confidence: 0.9,
  reason: "relevant",
};
export function deferred<T>(cleanupValue: T) {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  cleanup.push(() => resolve(cleanupValue));
  return { promise, resolve };
}
export async function until(predicate: () => boolean) {
  const deadline = performance.now() + 5_000;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await realDelay(5);
  }
  throw new Error("Fixture did not reach expected stage");
}
export function settleRun(
  handlers: ReturnType<typeof createHookHandlers>,
  context: { runId: string; sessionId?: string; sessionKey?: string },
  reply?: string,
) {
  return handlers.onAgentLifecycleEvent({
    ...context,
    stream: "lifecycle",
    seq: 1,
    ts: Date.now(),
    data: {
      phase: "end",
      executionSettled: true,
      ...(reply === undefined
        ? {}
        : { terminalReply: { disposition: "visible", text: reply } }),
    },
  });
}

export async function captureCallbackBucket(
  slot: string,
  record: () => Promise<void>,
): Promise<Map<unknown, unknown>> {
  const set = vi.spyOn(Map.prototype, "set");
  try {
    await record();
    const write = set.mock.calls.findIndex(([key]) => key === slot);
    const bucket = set.mock.contexts[write];
    if (!(bucket instanceof Map)) throw new Error("Callback bucket not found");
    return bucket;
  } finally {
    set.mockRestore();
  }
}

export function fixture(existingRoot?: string) {
  const root =
    existingRoot ?? fs.mkdtempSync(path.join(os.tmpdir(), "prompt-budget-"));
  if (!existingRoot) roots.push(root);
  const workspace = path.join(root, "workspace");
  const skillDir = path.join(workspace, "skills", "fixture");
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, "SKILL.md"),
    "---\nname: fixture\ndescription: Fixture skill.\n---\nInstructions.",
  );
  const tracker = SessionTracker.create(root);
  let config = resolveConfig({});
  const search = vi.fn<NonNullable<HookDeps["qmdSkillIndex"]>["search"]>(
    async () => [],
  );
  const evaluate = vi.fn<OpenClawPluginApi["runtime"]["decisions"]["evaluate"]>(
    async () => gateResponse(0.5),
  );
  const selector = vi.fn<NonNullable<HookDeps["routingSelector"]>>(
    async () => selected,
  );
  const lifecycle = new AbortController();
  const getWorkingSetSkills = vi.fn(async () => ["fixture"]);
  const sessionLookup = vi.fn<
    (params: { agentId?: string; sessionId: string }) => Promise<
      | {
          sessionKey: string;
          entry: { sessionId: string };
        }
      | undefined
    >
  >(async ({ sessionId }) => ({
    sessionKey: ctx.sessionKey,
    entry: { sessionId },
  }));
  const listSessionEntries = vi.fn(() => {
    throw new Error("synchronous listing is forbidden");
  });
  const turnAssociations = new TurnAssociationRegistry();
  const handlers = createHookHandlers({
    api: {
      config: { agents: { defaults: { decisionModel: "fixture/decision" } } },
      lifecycle: { signal: lifecycle.signal },
      runtime: {
        decisions: { evaluate },
        state: { resolveStateDir: () => root },
        agent: {
          resolveAgentWorkspaceDir: () => workspace,
          session: {
            getSessionEntryByIdAsync: sessionLookup,
            listSessionEntries,
          },
        },
      },
    } as unknown as OpenClawPluginApi,
    dataRoot: root,
    tracker,
    statsAggregator: StatsAggregator.create(root),
    turnAssociations,
    config: () => config,
    refreshLiveConfigFromRuntime: () => {},
    getWorkingSetSkills,
    qmdSkillIndex: {
      search,
      schedule: () => {},
      getStatus: () => "ready",
      close: async () => {},
    },
    routingSelector: selector,
  });
  disposals.push(() => handlers.disposePromptWork());
  disposals.push(() => handlers.reviewScheduler.dispose());
  let active = true;
  cleanup.push(() => {
    active = false;
  });
  const onBeforePromptBuild = handlers.onBeforePromptBuild;
  handlers.onBeforePromptBuild = (event, ctx) =>
    track(
      onBeforePromptBuild(event, {
        ...ctx,
        hookInvocation: {
          assertActive: () => {
            if (!active) throw new Error("Fixture disposed");
            ctx.hookInvocation?.assertActive();
          },
        },
      }),
    );
  return {
    root,
    tracker,
    search,
    evaluate,
    selector,
    lifecycle,
    getWorkingSetSkills,
    handlers,
    sessionLookup,
    listSessionEntries,
    turnAssociations,
    setConfig: (next: typeof config) => {
      config = next;
    },
  };
}

export function gateResponse(probabilityTrue: number) {
  return {
    status: "ok" as const,
    provenance: {
      providerId: "fixture",
      rubricVersion: "2",
      runtimeGeneration: "test",
    },
    result: {
      model: "fixture/decision",
      answers: {
        needs_skill_routing: { type: "boolean" as const, probabilityTrue },
      },
    },
  };
}

export async function retainedReplayFixture() {
  const before = fixture();
  const admitted = { ...event, currentUserMessageId: "retained" };
  await before.handlers.onBeforePromptBuild(admitted, ctx);
  const retained = before.tracker.getCurrentState(ctx.sessionId)!.turnKey!;
  await before.handlers.disposePromptWork();
  const f = fixture(before.root);
  await f.handlers.onBeforePromptBuild(
    { ...event, currentUserMessageId: "newer" },
    { ...ctx, runId: "newer-run" },
  );
  const newer = f.tracker.getCurrentState(ctx.sessionId);
  const replayCtx = { ...ctx, runId: "retained-run", sessionKey: undefined };
  const currentKey = "agent:main:direct:current";
  const match = {
    sessionKey: currentKey,
    entry: { sessionId: ctx.sessionId },
  };
  return { f, admitted, retained, newer, replayCtx, match };
}
