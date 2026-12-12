import { operations } from "./prompt.test-helper.js";
import {
  ctx,
  event,
  selected,
  fixture,
  deferred,
  until,
  settleRun,
  settleFixture,
  track,
} from "./prompt.test-helper.js";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { resolveConfig } from "../config.js";
import * as skillInventory from "../skills/index.js";
import * as relationGraph from "../skills/relation-graph.js";
import { MAX_PROMPT_HOOK_TIMEOUT_MS } from "./prompt-budget.js";
import type {
  PluginHookAgentContext,
  PluginHookBeforePromptBuildEvent,
  PluginHookBeforePromptBuildResult,
} from "./types.js";
import { emitAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";

vi.mock("openclaw/plugin-sdk/agent-harness-runtime", () => ({
  emitAgentEvent: vi.fn(),
}));
type Handler = (
  event: PluginHookBeforePromptBuildEvent,
  ctx: PluginHookAgentContext,
) => Promise<PluginHookBeforePromptBuildResult | undefined>;
let hostRunner: (registry: {
  typedHooks: {
    hookName: string;
    pluginId: string;
    timeoutMs: number;
    handler: Handler;
  }[];
}) => { runBeforePromptBuild: Handler };
beforeAll(async () => {
  // Exercise the installed host's actual timeout/merge semantics, not a copied runner.
  const dist = path.dirname(createRequire(import.meta.url).resolve("openclaw"));
  const entry = fs
    .readdirSync(dist)
    .find(
      (name) =>
        /^hooks-.*\.mjs$/.test(name) &&
        fs
          .readFileSync(path.join(dist, name), "utf8")
          .includes("createHookRunner as "),
    );
  if (!entry) throw new Error("Installed OpenClaw hook runner not found");
  const source = fs.readFileSync(path.join(dist, entry), "utf8");
  const exportedName = /createHookRunner as (\w+)/.exec(source)?.[1];
  if (!exportedName) throw new Error("Installed hook runner export not found");
  const module = await import(
    /* @vite-ignore */ pathToFileURL(path.join(dist, entry)).href
  );
  hostRunner = module[exportedName];
});

describe("prompt routing deadlines", () => {
  it("drains a blocked handler during early-exit cleanup before resetting mocks", async () => {
    const f = fixture();
    const search = deferred<[]>([]);
    f.search.mockReturnValue(search.promise);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const pending = f.handlers.onBeforePromptBuild(event, ctx);
    await until(() => f.search.mock.calls.length > 0);
    await settleFixture();
    expect(operations.size).toBe(0);
    expect((await pending)?.prependContext).toBeUndefined();
    expect(f.selector).not.toHaveBeenCalled();
  });

  it.each(["named", "anonymous"])(
    "shares %s turn work across concurrent reentry and serial prompt rebuild",
    async (kind) => {
      const f = fixture();
      const callCtx = kind === "anonymous" ? { ...ctx, runId: undefined } : ctx;
      const selection = deferred<typeof selected>(selected);
      f.selector.mockReturnValue(selection.promise);
      const merge = vi.spyOn(f.tracker, "mergeTurnAndPersist");
      const first = f.handlers.onBeforePromptBuild(event, callCtx);
      await until(() => f.selector.mock.calls.length > 0);
      const second = f.handlers.onBeforePromptBuild(event, callCtx);
      await until(() => f.getWorkingSetSkills.mock.calls.length === 2);
      selection.resolve(selected);
      const [one, two] = await Promise.all([first, second]);
      expect(one?.prependContext).toContain("\n- fixture: Fixture skill.");
      expect(two?.prependContext).toEqual(one?.prependContext);
      const third = await f.handlers.onBeforePromptBuild(event, callCtx);
      expect(third?.prependContext).toEqual(one?.prependContext);
      expect(f.selector).toHaveBeenCalledTimes(1);
      expect(f.search).toHaveBeenCalledTimes(1);
      expect(merge).toHaveBeenCalledTimes(1);
      expect(
        vi
          .mocked(emitAgentEvent)
          .mock.calls.filter(([event]) => event.data.phase === "rerank"),
      ).toHaveLength(1);
    },
  );

  it.each(["named", "anonymous"])(
    "does not duplicate %s selection while tracker preparation is pending",
    async (kind) => {
      const f = fixture();
      const callCtx = kind === "anonymous" ? { ...ctx, runId: undefined } : ctx;
      const release = deferred<void>(undefined);
      const original = f.tracker.preparePromptTurn.bind(f.tracker);
      const prepare = vi
        .spyOn(f.tracker, "preparePromptTurn")
        .mockImplementationOnce(async (params) => {
          await release.promise;
          return original(params);
        });
      const first = f.handlers.onBeforePromptBuild(event, callCtx);
      await until(() => prepare.mock.calls.length === 1);
      const second = f.handlers.onBeforePromptBuild(event, callCtx);
      await until(() => f.getWorkingSetSkills.mock.calls.length === 2);
      release.resolve();
      const [result] = await Promise.all([first, second]);
      expect(result?.prependContext).toContain("\n- fixture: Fixture skill.");
      await f.handlers.onBeforePromptBuild(event, callCtx);
      expect(f.selector).toHaveBeenCalledTimes(1);
      expect(f.search).toHaveBeenCalledTimes(1);
    },
  );

  it("checks each joining invocation before returning shared dynamic context", async () => {
    const f = fixture();
    const selection = deferred<typeof selected>(selected);
    f.selector.mockReturnValue(selection.promise);
    const first = f.handlers.onBeforePromptBuild(event, ctx);
    await until(() => f.selector.mock.calls.length > 0);
    let active = true;
    const second = f.handlers.onBeforePromptBuild(event, {
      ...ctx,
      hookInvocation: {
        assertActive: () => {
          if (!active) throw new Error("inactive joined caller");
        },
      },
    });
    await until(() => f.getWorkingSetSkills.mock.calls.length === 2);
    active = false;
    selection.resolve(selected);
    expect((await first)?.prependContext).toContain(
      "\n- fixture: Fixture skill.",
    );
    expect((await second)?.prependContext).toBeUndefined();
    expect(f.selector).toHaveBeenCalledTimes(1);
  });

  it.each(["pending", "completed"] as const)(
    "late agent_end for turn A preserves turn B’s %s selector and cached result",
    async (phase) => {
      const f = fixture();
      await f.handlers.onBeforePromptBuild(event, ctx);
      const selection = deferred<typeof selected>(selected);
      f.selector.mockReturnValueOnce(selection.promise);
      const nextCtx = { ...ctx, runId: "turn-b" };
      const next = f.handlers.onBeforePromptBuild(event, nextCtx);
      await until(() => f.selector.mock.calls.length === 2);
      const signal = f.selector.mock.calls[1][0].signal;
      if (phase === "completed") {
        selection.resolve(selected);
        expect((await next)?.prependContext).toContain(
          "\n- fixture: Fixture skill.",
        );
      }
      await f.handlers.onAgentEnd(
        {
          runId: "turn",
          messages: [{ role: "assistant", content: "Turn A complete" }],
          success: true,
        },
        ctx,
      );
      await settleRun(f.handlers, ctx);
      expect(
        f.tracker.getTurnState("session", "turn")?.timestamps?.end,
      ).toBeTruthy();
      expect(signal?.aborted).toBe(false);
      selection.resolve(selected);
      const result = await next;
      expect(result?.prependContext).toContain("\n- fixture: Fixture skill.");
      const replay = await f.handlers.onBeforePromptBuild(event, nextCtx);
      expect(replay?.prependContext).toEqual(result?.prependContext);
      expect(f.selector).toHaveBeenCalledTimes(2);
      expect(f.search).toHaveBeenCalledTimes(2);
    },
  );

  it("keeps selection failure terminal and admits a genuine next turn", async () => {
    const f = fixture();
    f.selector.mockRejectedValueOnce(new Error("selection failed"));
    expect(
      (await f.handlers.onBeforePromptBuild(event, ctx))?.prependContext,
    ).toBeUndefined();
    expect(
      (await f.handlers.onBeforePromptBuild(event, ctx))?.prependContext,
    ).toBeUndefined();
    expect(f.selector).toHaveBeenCalledTimes(1);
    const next = await f.handlers.onBeforePromptBuild(
      {
        prompt: "fixture next",
        messages: [{ role: "user", content: "fixture next" }],
      },
      { ...ctx, runId: "next" },
    );
    expect(next?.prependContext).toContain("\n- fixture: Fixture skill.");
    expect(f.selector).toHaveBeenCalledTimes(2);
  });

  it("refreshes static context when replaying the cached dynamic result", async () => {
    const f = fixture();
    const first = await f.handlers.onBeforePromptBuild(event, ctx);
    f.getWorkingSetSkills.mockResolvedValue([]);
    f.setConfig(
      resolveConfig({
        skills: { includeWorkspaceSkills: false, includeWorkshopSkills: false },
      }),
    );
    const second = await f.handlers.onBeforePromptBuild(event, ctx);
    expect(first?.appendSystemContext).toContain("### Working set skills");
    expect(second?.appendSystemContext).not.toContain("### Working set skills");
    expect(second?.prependContext).toEqual(first?.prependContext);
    expect(f.selector).toHaveBeenCalledTimes(1);
  });

  it("aborts the selector on lifecycle stop and drains accepted work before disposal", async () => {
    const f = fixture();
    const selection = deferred<typeof selected>(selected);
    f.selector.mockReturnValue(selection.promise);
    const first = f.handlers.onBeforePromptBuild(event, ctx);
    await until(() => f.selector.mock.calls.length > 0);
    const signal = f.selector.mock.calls[0][0].signal;
    expect(signal?.aborted).toBe(false);
    f.lifecycle.abort();
    expect(signal?.aborted).toBe(true);
    let disposed = false;
    const disposal = f.handlers.disposePromptWork().then(() => {
      disposed = true;
    });
    await Promise.resolve();
    expect(disposed).toBe(false);
    expect((await first)?.prependContext).toBeUndefined();
    const next = await f.handlers.onBeforePromptBuild(event, {
      ...ctx,
      runId: "next",
    });
    expect(next?.appendSystemContext).toContain("### Working set skills");
    expect(f.selector).toHaveBeenCalledTimes(1);
    selection.resolve(selected);
    await disposal;
    expect(f.tracker.getCurrentState("session")?.matchedSkills).toBeUndefined();
  });

  it("aborts a replaced turn before starting the next selector", async () => {
    const f = fixture();
    const selection = deferred<typeof selected>(selected);
    f.selector.mockReturnValueOnce(selection.promise);
    const first = f.handlers.onBeforePromptBuild(event, ctx);
    await until(() => f.selector.mock.calls.length > 0);
    const signal = f.selector.mock.calls[0][0].signal;
    const next = await f.handlers.onBeforePromptBuild(event, {
      ...ctx,
      runId: "next",
    });
    expect(signal?.aborted).toBe(true);
    expect(next?.prependContext).toContain("\n- fixture: Fixture skill.");
    expect((await first)?.prependContext).toBeUndefined();
    selection.resolve(selected);
  });

  it("cancels a superseded selector even when the next turn disables dynamic routing", async () => {
    const f = fixture();
    const selection = deferred<typeof selected>(selected);
    f.selector.mockReturnValue(selection.promise);
    const first = f.handlers.onBeforePromptBuild(event, ctx);
    await until(() => f.selector.mock.calls.length > 0);
    const signal = f.selector.mock.calls[0][0].signal;
    f.setConfig(
      resolveConfig({
        routing: {
          skills: { search: { limit: 0 } },
        },
      }),
    );
    const next = await f.handlers.onBeforePromptBuild(event, {
      ...ctx,
      runId: "next",
    });
    expect(signal?.aborted).toBe(true);
    expect(next?.prependContext).toBeUndefined();
    expect((await first)?.prependContext).toBeUndefined();
    selection.resolve(selected);
    expect(f.selector).toHaveBeenCalledTimes(1);
  });

  it("does not admit retrieval after cancellation during inventory discovery", async () => {
    const f = fixture();
    const release = deferred<void>(undefined);
    const original = skillInventory.listAvailableSkills;
    let discovering = false;
    vi.spyOn(skillInventory, "listAvailableSkills").mockImplementation(
      async (params) => {
        const result = await original(params);
        if (!params.source) {
          discovering = true;
          await release.promise;
        }
        return result;
      },
    );
    const pending = f.handlers.onBeforePromptBuild(event, ctx);
    await until(() => discovering);
    f.lifecycle.abort();
    expect((await pending)?.prependContext).toBeUndefined();
    release.resolve();
    await f.handlers.disposePromptWork();
    expect(f.search).not.toHaveBeenCalled();
    expect(f.selector).not.toHaveBeenCalled();
  });

  it("does not publish successful discovery events after lifecycle cancellation", async () => {
    const f = fixture();
    const search = deferred<[]>([]);
    f.search.mockReturnValue(search.promise);
    const pending = f.handlers.onBeforePromptBuild(event, ctx);
    await until(() => f.search.mock.calls.length > 0);
    f.lifecycle.abort();
    expect((await pending)?.prependContext).toBeUndefined();
    search.resolve([]);
    await f.handlers.disposePromptWork();
    expect(f.selector).not.toHaveBeenCalled();
    expect(
      vi
        .mocked(emitAgentEvent)
        .mock.calls.filter(
          ([event]) =>
            event.data.phase === "search" && event.data.state === "completed",
        ),
    ).toHaveLength(0);
  });

  it("cancels in-flight turn work on session_end", async () => {
    const f = fixture();
    const selection = deferred<typeof selected>(selected);
    f.selector.mockReturnValue(selection.promise);
    const pending = f.handlers.onBeforePromptBuild(event, ctx);
    await until(() => f.selector.mock.calls.length > 0);
    const signal = f.selector.mock.calls[0][0].signal;
    await f.handlers.onSessionEnd(
      { sessionId: "session", messageCount: 1 },
      { agentId: "main", sessionId: "session" },
    );
    expect(signal?.aborted).toBe(true);
    expect((await pending)?.prependContext).toBeUndefined();
    selection.resolve(selected);
  });

  it("retains context after 12-second retrieval through the installed host", async () => {
    const f = fixture();
    const search = deferred<[]>([]);
    f.search.mockReturnValue(search.promise);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const runner = hostRunner({
      typedHooks: [
        {
          hookName: "before_prompt_build",
          pluginId: "skill-harness",
          timeoutMs: MAX_PROMPT_HOOK_TIMEOUT_MS,
          handler: f.handlers.onBeforePromptBuild,
        },
      ],
    });
    const pending = runner.runBeforePromptBuild(event, ctx);
    await until(() => f.search.mock.calls.length > 0);
    await vi.advanceTimersByTimeAsync(12_000);
    search.resolve([]);
    const result = await pending;
    expect(result?.appendSystemContext).toContain("### Working set skills");
    expect(result?.prependContext).toContain("\n- fixture: Fixture skill.");
    expect(f.tracker.getCurrentState("session")?.matchedSkills).toEqual([
      "fixture",
    ]);
  });

  it("uses live larger budgets without changing the host registration", async () => {
    const f = fixture();
    f.setConfig(
      resolveConfig({
        qmd: { timeoutMs: 30_000 },
      }),
    );
    const search = deferred<[]>([]);
    f.search.mockReturnValue(search.promise);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const runner = hostRunner({
      typedHooks: [
        {
          hookName: "before_prompt_build",
          pluginId: "skill-harness",
          timeoutMs: MAX_PROMPT_HOOK_TIMEOUT_MS,
          handler: f.handlers.onBeforePromptBuild,
        },
      ],
    });
    const pending = runner.runBeforePromptBuild(event, ctx);
    await until(() => f.search.mock.calls.length > 0);
    await vi.advanceTimersByTimeAsync(25_000);
    search.resolve([]);
    expect((await pending)?.prependContext).toContain(
      "\n- fixture: Fixture skill.",
    );
  });

  it("bounds a stalled skill search and ignores its late result", async () => {
    const f = fixture();
    const search = deferred<[]>([]);
    f.search.mockReturnValue(search.promise);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const pending = f.handlers.onBeforePromptBuild(event, ctx);
    await until(() => f.search.mock.calls.length > 0);
    await vi.advanceTimersByTimeAsync(15_000);
    // A timed-out QMD search can still leave deterministic name evidence.
    const result = await pending;
    expect(result?.prependContext).toContain("\n- fixture: Fixture skill.");
    expect(f.selector).toHaveBeenCalledTimes(1);
    search.resolve([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.selector).toHaveBeenCalledTimes(1);
    expect(
      vi
        .mocked(emitAgentEvent)
        .mock.calls.filter(
          ([event]) =>
            event.data.phase === "pipeline" && event.data.state !== "started",
        ),
    ).toHaveLength(1);
  });

  it("does not commit selection to a superseded turn", async () => {
    const f = fixture();
    const selection = deferred<typeof selected>(selected);
    f.selector.mockReturnValue(selection.promise);
    const pending = f.handlers.onBeforePromptBuild(event, ctx);
    await until(() => f.selector.mock.calls.length > 0);
    await f.tracker.preparePromptTurn({
      sessionId: "session",
      agentId: "main",
      runId: "new-turn",
      input: "next",
      startedAt: new Date().toISOString(),
    });
    selection.resolve(selected);
    const result = await pending;
    expect(result?.prependContext).toBeUndefined();
    expect(f.tracker.getCurrentState("session")?.turnKey).toBe("new-turn");
    expect(f.tracker.getCurrentState("session")?.matchedSkills).toBeUndefined();
    expect(
      vi
        .mocked(emitAgentEvent)
        .mock.calls.filter(([event]) => event.data.phase === "rerank"),
    ).toHaveLength(0);
  });

  it("fails open on selector timeout and ignores its late selection", async () => {
    const f = fixture();
    const selection = deferred<typeof selected>(selected);
    f.selector.mockReturnValue(selection.promise);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const pending = f.handlers.onBeforePromptBuild(event, ctx);
    await until(() => f.selector.mock.calls.length > 0);
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await pending;
    expect(f.selector.mock.calls[0][0].signal?.aborted).toBe(true);
    await f.handlers.onBeforePromptBuild(event, ctx);
    expect(f.selector).toHaveBeenCalledTimes(1);
    expect(result?.appendSystemContext).toContain("### Working set skills");
    expect(result?.prependContext).toBeUndefined();
    selection.resolve(selected);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.tracker.getCurrentState("session")?.matchedSkills).toEqual([]);
    const terminal = vi
      .mocked(emitAgentEvent)
      .mock.calls.filter(
        ([event]) =>
          event.data.phase === "pipeline" && event.data.state !== "started",
      );
    expect(terminal).toHaveLength(1);
  });

  it("does not persist after the host invalidates the invocation", async () => {
    const f = fixture();
    const search = deferred<[]>([]);
    f.search.mockReturnValue(search.promise);
    let active = true;
    const pending = f.handlers.onBeforePromptBuild(event, {
      ...ctx,
      hookInvocation: {
        assertActive: () => {
          if (!active) throw Error("host expired");
        },
      },
    });
    await until(() => f.search.mock.calls.length > 0);
    active = false;
    search.resolve([]);
    await pending;
    expect(f.selector).not.toHaveBeenCalled();
    expect(f.tracker.getCurrentState("session")?.matchedSkills).toBeUndefined();
  });

  it("does not prepare an expired turn and releases its reservation for a retry", async () => {
    const f = fixture();
    const release = deferred<void>(undefined);
    const original = f.tracker.preparePromptTurn.bind(f.tracker);
    const prepare = vi
      .spyOn(f.tracker, "preparePromptTurn")
      .mockImplementationOnce((params) =>
        track(
          (async () => {
            await release.promise;
            return original(params);
          })(),
        ),
      );
    let active = true;
    const invocation = {
      assertActive: () => {
        if (!active) throw new Error("host expired");
      },
    };
    const pending = f.handlers.onBeforePromptBuild(event, {
      ...ctx,
      hookInvocation: invocation,
    });
    await until(() => prepare.mock.calls.length > 0);
    active = false;
    release.resolve();
    await pending;
    expect(f.tracker.getCurrentState("session")?.turnKey).toBeUndefined();
    expect(f.search).not.toHaveBeenCalled();
    expect(f.selector).not.toHaveBeenCalled();
    active = true;
    const result = await f.handlers.onBeforePromptBuild(event, {
      ...ctx,
      hookInvocation: invocation,
    });
    expect(result?.prependContext).toContain("\n- fixture: Fixture skill.");
    expect(f.tracker.getCurrentState("session")?.turnKey).toBe("turn");
  });

  it("rechecks validity inside a delayed persistence operation", async () => {
    const f = fixture();
    const release = deferred<void>(undefined);
    const original = f.tracker.mergeTurnAndPersist.bind(f.tracker);
    const merge = vi
      .spyOn(f.tracker, "mergeTurnAndPersist")
      .mockImplementation((params) =>
        track(
          (async () => {
            await release.promise;
            return original(params);
          })(),
        ),
      );
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const pending = f.handlers.onBeforePromptBuild(event, ctx);
    await until(() => merge.mock.calls.length > 0);
    await vi.advanceTimersByTimeAsync(21_500);
    const result = await pending;
    expect(result?.appendSystemContext).toContain("### Working set skills");
    expect(result?.prependContext).toBeUndefined();
    release.resolve();
    await until(() => f.tracker.getCurrentState("session") !== undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.tracker.getCurrentState("session")?.matchedSkills).toBeUndefined();
    expect(
      vi
        .mocked(emitAgentEvent)
        .mock.calls.filter(([event]) => event.data.phase === "rerank"),
    ).toHaveLength(0);
  });
});
