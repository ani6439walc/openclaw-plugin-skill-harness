import { retainedReplayFixture } from "./prompt.test-helper.js";
import {
  ctx,
  event,
  selected,
  fixture,
  deferred,
  until,
  settleRun,
  captureCallbackBucket,
} from "./prompt.test-helper.js";
import { describe, expect, it, vi } from "vitest";
import { logger } from "../api.js";
import { resolveConfig } from "../config.js";
import * as skillInventory from "../skills/index.js";
import * as relationGraph from "../skills/relation-graph.js";
import type { PluginHookAgentContext } from "./types.js";
import { emitAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";

vi.mock("openclaw/plugin-sdk/agent-harness-runtime", () => ({
  emitAgentEvent: vi.fn(),
}));
describe("native admission identity", () => {
  it("joins pending selection and tracker preparation across correlation run IDs", async () => {
    const f = fixture();
    const selection = deferred<typeof selected>(selected);
    f.selector.mockReturnValue(selection.promise);
    const prepare = vi.spyOn(f.tracker, "preparePromptTurn");
    const admitted = { ...event, currentUserMessageId: "admission-a" };
    const first = f.handlers.onBeforePromptBuild(admitted, ctx);
    await until(() => f.selector.mock.calls.length === 1);
    const second = f.handlers.onBeforePromptBuild(admitted, {
      ...ctx,
      runId: "rebuild",
    });
    await until(() => f.getWorkingSetSkills.mock.calls.length === 2);
    selection.resolve(selected);
    const [one, two] = await Promise.all([first, second]);
    expect(two?.prependContext).toEqual(one?.prependContext);
    expect(one?.prependContext).toContain("\n- fixture: Fixture skill.");
    expect(f.selector).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(f.turnAssociations.resolve("rebuild")).toEqual(
      f.turnAssociations.resolve(ctx.runId),
    );
  });

  it.each(["", " ", "admission-a", " admission-a "])(
    "keeps the opaque native ID %j separate from its neighbors",
    async (id) => {
      const f = fixture();
      const callCtx = { ...ctx, runId: undefined };
      await f.handlers.onBeforePromptBuild(
        { ...event, currentUserMessageId: id },
        callCtx,
      );
      await f.handlers.onBeforePromptBuild(
        { ...event, currentUserMessageId: `${id}!` },
        callCtx,
      );
      expect(f.selector).toHaveBeenCalledTimes(2);
    },
  );

  it("never revives a finalized or superseded admission for a rebuild", async () => {
    const f = fixture();
    const admitted = { ...event, currentUserMessageId: "admission-a" };
    await f.handlers.onBeforePromptBuild(admitted, ctx);
    await f.handlers.onAgentEnd(
      { messages: [{ role: "assistant", content: "done" }], success: true },
      ctx,
    );
    await settleRun(f.handlers, ctx);
    const prepare = vi.spyOn(f.tracker, "preparePromptTurn");
    const replay = await f.handlers.onBeforePromptBuild(admitted, {
      ...ctx,
      runId: "rebuilt-final",
    });
    expect(replay?.prependContext).toBeUndefined();
    expect(replay?.appendSystemContext).toContain("### Working set skills");
    expect(prepare).not.toHaveBeenCalled();
    expect(f.selector).toHaveBeenCalledTimes(1);
    await f.handlers.onBeforePromptBuild(
      { ...event, currentUserMessageId: "admission-b" },
      { ...ctx, runId: "next" },
    );
    const turnB = f.tracker.getCurrentState("session")?.turnKey;
    await f.handlers.onBeforePromptBuild(admitted, {
      ...ctx,
      runId: "late-rebuild",
    });
    expect(f.selector).toHaveBeenCalledTimes(2);
    expect(f.tracker.getCurrentState("session")?.turnKey).toBe(turnB);
  });

  it("rebinds a superseded pending admission for exact completion without rerouting", async () => {
    const f = fixture();
    const first = { ...event, currentUserMessageId: "first" };
    const warn = vi.spyOn(logger, "warn");
    await f.handlers.onBeforePromptBuild(first, ctx);
    const oldTurn = f.tracker.getCurrentState(ctx.sessionId)!.turnKey!;
    await f.handlers.onBeforePromptBuild(
      { ...event, currentUserMessageId: "new" },
      { ...ctx, runId: "new-run" },
    );
    const newTurn = f.tracker.getCurrentState(ctx.sessionId)!.turnKey;
    const replayCtx = { ...ctx, runId: "late-alias" };
    await f.handlers.onBeforePromptBuild(first, replayCtx);
    expect(f.turnAssociations.resolve(replayCtx.runId)?.turnKey).toBe(oldTurn);
    expect(f.selector).toHaveBeenCalledTimes(2);
    await f.handlers.onAgentEnd({ messages: [], success: true }, replayCtx);
    await settleRun(f.handlers, replayCtx);
    expect(
      f.tracker.getTurnState(ctx.sessionId, oldTurn)?.timestamps?.end,
    ).toBeTruthy();
    expect(f.tracker.getCurrentState(ctx.sessionId)?.turnKey).toBe(newTurn);
    await f.handlers.onBeforePromptBuild(first, {
      ...ctx,
      runId: "closed-alias",
    });
    expect(f.turnAssociations.resolve("closed-alias")).toBeUndefined();
    expect(
      warn.mock.calls.some(([message]) =>
        message.startsWith("before_prompt_build hook error"),
      ),
    ).toBe(false);
  });

  it("settles a pinned anonymous predecessor in history and leaves its successor open", async () => {
    const f = fixture();
    const anonymousCtx = { ...ctx, runId: undefined };
    const firstCtx = { ...ctx, runId: "anonymous:observed-first" };
    const secondCtx = { ...ctx, runId: "unseen-second" };
    await f.handlers.onBeforePromptBuild(
      { ...event, currentUserMessageId: "first" },
      anonymousCtx,
    );
    const firstKey = f.tracker.getCurrentState(ctx.sessionId)!.turnKey!;
    await f.handlers.onBeforeToolCall(
      { toolName: "read", params: {}, runId: firstCtx.runId },
      firstCtx,
    );
    expect(f.turnAssociations.resolve(firstCtx.runId)?.turnKey).toBe(firstKey);
    await f.handlers.onBeforePromptBuild(
      { ...event, currentUserMessageId: "second" },
      anonymousCtx,
    );
    const secondKey = f.tracker.getCurrentState(ctx.sessionId)!.turnKey;
    expect(secondKey).not.toBe(firstKey);

    await settleRun(f.handlers, secondCtx);
    expect(f.turnAssociations.hasRun(secondCtx.runId)).toBe(false);
    expect(
      f.tracker.getCurrentState(ctx.sessionId)?.timestamps?.end,
    ).toBeUndefined();
    await f.handlers.onAgentEnd(
      {
        success: true,
        messages: [{ role: "assistant", content: "first answer" }],
      },
      firstCtx,
    );
    await settleRun(f.handlers, firstCtx);
    expect(f.tracker.getTurnState(ctx.sessionId, firstKey)).toMatchObject({
      result: "first answer",
      timestamps: { end: expect.any(String) },
    });
    expect(f.turnAssociations.hasRun(firstCtx.runId)).toBe(true);
    expect(f.turnAssociations.resolve(firstCtx.runId)).toBeUndefined();
    await settleRun(f.handlers, firstCtx);
    expect(
      f.tracker.getCurrentState(ctx.sessionId)?.timestamps?.end,
    ).toBeUndefined();

    await f.handlers.onAgentEnd(
      {
        success: true,
        messages: [{ role: "assistant", content: "second answer" }],
      },
      secondCtx,
    );
    await settleRun(f.handlers, secondCtx);
    expect(f.tracker.getCurrentState(ctx.sessionId)).toMatchObject({
      turnKey: secondKey,
      result: "second answer",
      timestamps: { end: expect.any(String) },
    });
  });

  it.each(["unavailable", "error"] as const)(
    "preserves a pending native turn’s persisted selection when replay is %s",
    async (failure) => {
      const before = fixture();
      const admitted = {
        ...event,
        currentUserMessageId: "persisted-admission",
      };
      await before.handlers.onBeforePromptBuild(admitted, ctx);
      const persisted = before.tracker.getCurrentState(ctx.sessionId)!;
      expect(persisted.matchedSkills).toEqual(["fixture"]);
      await before.handlers.disposePromptWork();
      const after = fixture(before.root);
      after.sessionLookup.mockResolvedValue(undefined);
      if (failure === "error")
        after.selector.mockRejectedValue(new Error("unavailable"));
      else after.selector.mockResolvedValue(undefined);
      await after.handlers.onBeforePromptBuild(admitted, {
        ...ctx,
        sessionKey: "",
        runId: "replay",
      });
      expect(after.selector).toHaveBeenCalledOnce();
      expect(after.tracker.getCurrentState(ctx.sessionId)).toEqual(persisted);
      expect(after.turnAssociations.resolve("replay")?.turnKey).toBe(
        persisted.turnKey,
      );
    },
  );

  it.each([
    { kind: "legacy", hostKey: "agent:main:direct:current", sdkKey: undefined },
    { kind: "legacy", hostKey: "", sdkKey: undefined },
    { kind: "native", hostKey: "agent:main:direct:current", sdkKey: undefined },
    { kind: "native", hostKey: "", sdkKey: "agent:main:direct:sdk" },
  ])(
    "binds $kind replay using the current host or SDK key ($hostKey/$sdkKey)",
    async ({ kind, hostKey, sdkKey }) => {
      const before = fixture();
      const admitted =
        kind === "native"
          ? { ...event, currentUserMessageId: "key-replay" }
          : event;
      await before.handlers.onBeforePromptBuild(admitted, ctx);
      const turnKey = before.tracker.getCurrentState(ctx.sessionId)?.turnKey;
      expect(turnKey).toBeTruthy();
      await before.handlers.disposePromptWork();

      const after = fixture(before.root);
      after.sessionLookup.mockResolvedValue(
        sdkKey
          ? { sessionKey: sdkKey, entry: { sessionId: ctx.sessionId } }
          : undefined,
      );
      if (kind === "legacy" && hostKey) {
        after.setConfig(
          resolveConfig({
            routing: {
              scope: {},
            },
          }),
        );
      }
      const expectedKey = hostKey || sdkKey || ctx.sessionKey;
      await after.handlers.onBeforePromptBuild(admitted, {
        ...ctx,
        sessionKey: hostKey,
      });
      expect(after.turnAssociations.resolve(ctx.runId)).toMatchObject({
        turnKey,
        sessionKey: expectedKey,
      });
      await after.handlers.onAgentEnd(
        {
          success: true,
          messages: [{ role: "assistant", content: "replayed answer" }],
        },
        { ...ctx, sessionKey: expectedKey },
      );
      await after.handlers.onAgentLifecycleEvent({
        ...ctx,
        sessionKey: expectedKey,
        stream: "lifecycle",
        seq: 1,
        ts: Date.now(),
        data: { phase: "end", executionSettled: true },
      });
      expect(after.tracker.getCurrentState(ctx.sessionId)).toMatchObject({
        turnKey,
        result: "replayed answer",
        timestamps: { end: expect.any(String) },
      });
    },
  );

  it.each(["host", "SDK"] as const)(
    "uses the current %s key to bind a retained native replay behind a newer admission",
    async (source) => {
      const before = fixture();
      const admitted = { ...event, currentUserMessageId: "retained" };
      await before.handlers.onBeforePromptBuild(admitted, ctx);
      const retained = before.tracker.getCurrentState(ctx.sessionId)!.turnKey!;
      await before.handlers.disposePromptWork();

      const after = fixture(before.root);
      await after.handlers.onBeforePromptBuild(
        { ...event, currentUserMessageId: "newer" },
        { ...ctx, runId: "newer-run" },
      );
      const newer = after.tracker.getCurrentState(ctx.sessionId)!.turnKey;
      const newKey = "agent:main:direct:current";
      after.sessionLookup.mockResolvedValue({
        sessionKey: newKey,
        entry: { sessionId: ctx.sessionId },
      });
      const replayCtx = {
        ...ctx,
        runId: "retained-run",
        sessionKey: source === "host" ? newKey : "",
      };
      await after.handlers.onBeforePromptBuild(admitted, replayCtx);
      expect(after.turnAssociations.resolve(replayCtx.runId)).toMatchObject({
        turnKey: retained,
        sessionKey: newKey,
      });
      expect(after.tracker.getCurrentState(ctx.sessionId)?.turnKey).toBe(newer);

      await settleRun(after.handlers, { ...replayCtx, sessionKey: newKey });
      expect(
        after.tracker.getTurnState(ctx.sessionId, retained)?.timestamps?.end,
      ).toBeTruthy();
      expect(
        after.tracker.getCurrentState(ctx.sessionId)?.timestamps?.end,
      ).toBeUndefined();
    },
  );

  it("keeps a replay terminal if its turn settles while the canonical key lookup waits", async () => {
    const f = fixture();
    const first = { ...event, currentUserMessageId: "first" };
    await f.handlers.onBeforePromptBuild(first, ctx);
    const firstTurnKey = f.tracker.getCurrentState(ctx.sessionId)!.turnKey!;
    await f.handlers.onBeforePromptBuild(
      { ...event, currentUserMessageId: "newer" },
      { ...ctx, runId: "newer-run" },
    );
    const lookup = deferred<
      { sessionKey: string; entry: { sessionId: string } } | undefined
    >(undefined);
    f.sessionLookup.mockReturnValueOnce(lookup.promise);
    const pending = f.handlers.onBeforePromptBuild(first, {
      ...ctx,
      sessionKey: "",
      runId: "late-replay",
    });
    await until(() => f.sessionLookup.mock.calls.length === 1);
    await settleRun(f.handlers, ctx);
    expect(
      f.tracker.getTurnState(ctx.sessionId, firstTurnKey)?.timestamps?.end,
    ).toBeTruthy();
    lookup.resolve({
      sessionKey: ctx.sessionKey,
      entry: { sessionId: ctx.sessionId },
    });
    await pending;
    expect(f.turnAssociations.hasRun("late-replay")).toBe(true);
    expect(f.turnAssociations.resolve("late-replay")).toBeUndefined();
  });

  it.each(["host", "SDK"])(
    "releases Review activity for a skipped native run with a %s key",
    async (source) => {
      const f = fixture();
      const skipped = { ...event, currentUserMessageId: "skipped" };
      await f.handlers.onBeforePromptBuild(skipped, {
        ...ctx,
        sessionKey: source === "host" ? ctx.sessionKey : undefined,
        inputProvenance: { kind: "internal_system" },
      });
      expect(f.tracker.getCurrentState(ctx.sessionId)?.turnKey).toBeUndefined();
      expect(f.turnAssociations.hasActiveSession(ctx.sessionId)).toBe(true);
      expect(f.turnAssociations.hasActiveSession(ctx.sessionKey)).toBe(true);
      await settleRun(f.handlers, { ...ctx, sessionId: "another-session" });
      await settleRun(f.handlers, { ...ctx, sessionKey: "agent:main:other" });
      expect(f.turnAssociations.hasActiveSession(ctx.sessionId)).toBe(true);

      await settleRun(f.handlers, ctx);
      expect(f.turnAssociations.hasActiveSession(ctx.sessionId)).toBe(false);
      expect(f.turnAssociations.hasActiveSession(ctx.sessionKey)).toBe(false);
      expect(f.turnAssociations.hasRun(ctx.runId)).toBe(true);

      await f.handlers.onBeforePromptBuild(
        { ...event, currentUserMessageId: "anonymous" },
        { ...ctx, runId: undefined },
      );
      const active = f.tracker.getCurrentState(ctx.sessionId);
      expect(active?.turnKey).toBeTruthy();
      await settleRun(f.handlers, ctx);
      expect(f.tracker.getCurrentState(ctx.sessionId)).toEqual(active);
    },
  );

  it.each(["same", "different", "already settled"])(
    "handles a pinned anonymous run rebuilt by the %s admission",
    async (admission) => {
      const f = fixture();
      const admitted = { ...event, currentUserMessageId: "admitted" };
      await f.handlers.onBeforePromptBuild(admitted, {
        ...ctx,
        runId: undefined,
      });
      const turnKey = f.tracker.getCurrentState(ctx.sessionId)!.turnKey!;
      await f.handlers.onBeforeToolCall(
        { toolName: "read", params: {}, runId: ctx.runId },
        ctx,
      );
      expect(f.turnAssociations.resolve(ctx.runId)?.turnKey).toBe(turnKey);
      if (admission === "already settled") await settleRun(f.handlers, ctx);
      const finalize = vi.spyOn(f.tracker, "finalizeTurnFromAgentEnd");
      await f.handlers.onBeforePromptBuild(
        admission === "different"
          ? { ...admitted, currentUserMessageId: "other" }
          : admitted,
        ctx,
      );
      const open = admission === "same";
      expect(f.turnAssociations.resolve(ctx.runId)?.turnKey).toBe(
        open ? turnKey : undefined,
      );
      await settleRun(f.handlers, ctx);
      expect(finalize).toHaveBeenCalledTimes(open ? 1 : 0);
      if (open)
        expect(
          f.tracker.getCurrentState(ctx.sessionId)?.timestamps?.end,
        ).toBeTruthy();
      expect(f.turnAssociations.hasRun(ctx.runId)).toBe(true);
      expect(f.turnAssociations.resolve(ctx.runId)).toBeUndefined();
    },
  );

  it.each([
    "settlement only",
    "key-only settlement",
    "settlement without identity",
    "with attempt",
    "wrong attempt key",
    "wrong settlement key",
    "wrong session ID",
    "aborted lookup",
    "ended session",
  ])(
    "correlates events during a retained replay lookup ($0)",
    async (scenario) => {
      const { f, admitted, retained, newer, replayCtx, match } =
        await retainedReplayFixture();
      const lookup = deferred<typeof match | undefined>(undefined);
      f.sessionLookup.mockReturnValueOnce(lookup.promise);
      let aborted = false;
      const pending = f.handlers.onBeforePromptBuild(admitted, {
        ...replayCtx,
        hookInvocation: {
          assertActive: () => {
            if (aborted) throw new Error("expired invocation");
          },
        },
      });
      await until(() => f.sessionLookup.mock.calls.length === 1);
      const finalize = vi.spyOn(f.tracker, "finalizeTurnFromAgentEnd");
      const wrongKey = "agent:main:direct:other";
      const settledCtx = {
        ...replayCtx,
        sessionId:
          scenario === "wrong session ID"
            ? "another-session"
            : scenario === "key-only settlement" ||
                scenario === "settlement without identity"
              ? undefined
              : ctx.sessionId,
        sessionKey:
          scenario === "wrong settlement key"
            ? wrongKey
            : scenario === "settlement without identity"
              ? undefined
              : match.sessionKey,
      };
      await settleRun(f.handlers, settledCtx);
      const hasAttempt =
        scenario === "with attempt" || scenario === "wrong attempt key";
      if (hasAttempt) {
        await f.handlers.onAgentEnd(
          {
            runId: replayCtx.runId,
            success: true,
            messages: [{ role: "assistant", content: "early reply" }],
          },
          {
            ...replayCtx,
            sessionKey:
              scenario === "wrong attempt key" ? wrongKey : match.sessionKey,
          },
        );
      }
      expect(finalize).not.toHaveBeenCalled();
      aborted = scenario === "aborted lookup";
      if (scenario === "ended session") {
        await f.handlers.onSessionEnd(
          { sessionId: ctx.sessionId, messageCount: 0 },
          ctx,
        );
      }
      lookup.resolve(match);
      await pending;

      if (scenario === "ended session") {
        expect(finalize).not.toHaveBeenCalled();
        expect(f.turnAssociations.hasRun(replayCtx.runId)).toBe(false);
        expect(f.turnAssociations.hasActiveSession(ctx.sessionId)).toBe(false);
        return;
      }
      const shouldSettle =
        scenario === "settlement only" ||
        scenario === "key-only settlement" ||
        hasAttempt;
      expect(finalize).toHaveBeenCalledTimes(shouldSettle ? 1 : 0);
      const turn = f.tracker.getTurnState(ctx.sessionId, retained);
      if (shouldSettle) expect(turn?.timestamps?.end).toBeTruthy();
      else expect(turn?.timestamps?.end).toBeUndefined();
      expect(turn?.result).toBe(
        scenario === "with attempt" ? "early reply" : undefined,
      );
      expect(f.turnAssociations.hasRun(replayCtx.runId)).toBe(true);
      if (shouldSettle || aborted) {
        expect(f.turnAssociations.resolve(replayCtx.runId)).toBeUndefined();
        await settleRun(f.handlers, settledCtx);
        expect(finalize).toHaveBeenCalledTimes(shouldSettle ? 1 : 0);
      } else {
        expect(f.turnAssociations.resolve(replayCtx.runId)?.turnKey).toBe(
          retained,
        );
        await settleRun(f.handlers, {
          ...replayCtx,
          sessionKey: match.sessionKey,
        });
        expect(finalize).toHaveBeenCalledOnce();
      }
      expect(f.tracker.getCurrentState(ctx.sessionId)).toEqual(newer);
      if (aborted) {
        await settleRun(f.handlers, { ...ctx, runId: "newer-run" });
        expect(f.turnAssociations.hasActiveSession(ctx.sessionId)).toBe(false);
      }
    },
  );

  it.each([
    "older SDK, newer host",
    "older persisted fallback, newer host",
    "older SDK, newer SDK",
    "older SDK after newer host settled",
    "older SDK, deferred settlement applied by newer host",
  ])("preserves the winning retained replay key ($0)", async (scenario) => {
    const { f, admitted, retained, newer, replayCtx, match } =
      await retainedReplayFixture();
    const firstLookup = deferred<typeof match | undefined>(undefined);
    f.sessionLookup
      .mockReturnValueOnce(firstLookup.promise)
      .mockResolvedValueOnce(match);
    const pending = f.handlers.onBeforePromptBuild(admitted, replayCtx);
    await until(() => f.sessionLookup.mock.calls.length === 1);
    const settleCtx = { ...replayCtx, sessionKey: match.sessionKey };
    const finalize = vi.spyOn(f.tracker, "finalizeTurnFromAgentEnd");
    const settledWhilePending = scenario.includes("deferred settlement");
    if (settledWhilePending) {
      await settleRun(f.handlers, settleCtx);
      expect(finalize).not.toHaveBeenCalled();
    }
    await f.handlers.onBeforePromptBuild(admitted, {
      ...replayCtx,
      sessionKey:
        scenario === "older SDK, newer SDK" ? undefined : match.sessionKey,
    });
    const settledEarly = scenario.endsWith("settled");
    if (settledEarly) await settleRun(f.handlers, settleCtx);
    if (settledWhilePending) expect(finalize).toHaveBeenCalledOnce();
    firstLookup.resolve(
      scenario.includes("persisted")
        ? undefined
        : {
            ...match,
            sessionKey: "agent:main:direct:old",
          },
    );
    await pending;
    if (!settledEarly && !settledWhilePending) {
      expect(f.turnAssociations.resolve(replayCtx.runId)).toMatchObject({
        turnKey: retained,
        sessionKey: match.sessionKey,
      });
    }
    await settleRun(f.handlers, settleCtx);
    expect(finalize).toHaveBeenCalledOnce();
    expect(
      f.tracker.getTurnState(ctx.sessionId, retained)?.timestamps?.end,
    ).toBeTruthy();
    expect(f.turnAssociations.resolve(replayCtx.runId)).toBeUndefined();
    expect(f.tracker.getCurrentState(ctx.sessionId)).toEqual(newer);
  });

  it.each([
    { callback: "settlement", validFirst: true },
    { callback: "settlement", validFirst: false },
    { callback: "attempt", validFirst: true },
    { callback: "attempt", validFirst: false },
  ])(
    "keeps the matching replay $callback across different keys (valid first: $validFirst)",
    async ({ callback, validFirst }) => {
      const { f, admitted, retained, newer, replayCtx, match } =
        await retainedReplayFixture();
      const lookup = deferred<typeof match | undefined>(undefined);
      f.sessionLookup.mockReturnValueOnce(lookup.promise);
      const pending = f.handlers.onBeforePromptBuild(admitted, replayCtx);
      await until(() => f.sessionLookup.mock.calls.length === 1);
      const finalize = vi.spyOn(f.tracker, "finalizeTurnFromAgentEnd");
      const valid = { ...replayCtx, sessionKey: match.sessionKey };
      const wrong = { ...replayCtx, sessionKey: "agent:main:direct:other" };
      for (const observed of validFirst ? [valid, wrong] : [wrong, valid]) {
        if (callback === "settlement") await settleRun(f.handlers, observed);
        else
          await f.handlers.onAgentEnd(
            {
              success: true,
              messages: [
                {
                  role: "assistant",
                  content: observed === valid ? "valid reply" : "wrong reply",
                },
              ],
            },
            observed,
          );
      }
      if (callback === "attempt") await settleRun(f.handlers, valid);
      expect(finalize).not.toHaveBeenCalled();
      lookup.resolve(match);
      await pending;

      expect(finalize).toHaveBeenCalledOnce();
      expect(f.tracker.getTurnState(ctx.sessionId, retained)).toMatchObject({
        timestamps: { end: expect.any(String) },
      });
      expect(f.tracker.getTurnState(ctx.sessionId, retained)?.result).toBe(
        callback === "attempt" ? "valid reply" : undefined,
      );
      expect(f.tracker.getCurrentState(ctx.sessionId)).toEqual(newer);
    },
  );

  it.each([
    { withAttempt: false, alreadyBound: false },
    { withAttempt: true, alreadyBound: false },
    { withAttempt: true, alreadyBound: true },
  ])(
    "drains the newer SDK key without redelivery (attempt: $withAttempt, already bound: $alreadyBound)",
    async ({ withAttempt, alreadyBound }) => {
      const { f, admitted, retained, newer, replayCtx, match } =
        await retainedReplayFixture();
      const oldKey = "agent:main:direct:old";
      const firstLookup = deferred<typeof match | undefined>(undefined);
      const secondLookup = deferred<typeof match | undefined>(undefined);
      f.sessionLookup
        .mockReturnValueOnce(firstLookup.promise)
        .mockReturnValueOnce(secondLookup.promise);
      const first = f.handlers.onBeforePromptBuild(admitted, replayCtx);
      await until(() => f.sessionLookup.mock.calls.length === 1);
      const resolveFirst = async () => {
        firstLookup.resolve({ ...match, sessionKey: oldKey });
        await first;
        expect(f.turnAssociations.resolve(replayCtx.runId)).toMatchObject({
          turnKey: retained,
          sessionKey: oldKey,
        });
      };
      if (alreadyBound) await resolveFirst();
      const second = f.handlers.onBeforePromptBuild(admitted, replayCtx);
      await until(() => f.sessionLookup.mock.calls.length === 2);
      const finalize = vi.spyOn(f.tracker, "finalizeTurnFromAgentEnd");
      const callbackCtx = { ...replayCtx, sessionKey: match.sessionKey };
      if (withAttempt)
        await f.handlers.onAgentEnd(
          {
            success: true,
            messages: [{ role: "assistant", content: "new key reply" }],
          },
          callbackCtx,
        );
      await settleRun(f.handlers, callbackCtx);
      if (!alreadyBound) await resolveFirst();
      expect(finalize).not.toHaveBeenCalled();
      expect(f.tracker.getCurrentState(ctx.sessionId)).toEqual(newer);

      secondLookup.resolve(match);
      await second;

      expect(finalize).toHaveBeenCalledOnce();
      expect(f.turnAssociations.resolve(replayCtx.runId)).toBeUndefined();
      expect(f.tracker.getTurnState(ctx.sessionId, retained)).toMatchObject({
        timestamps: { end: expect.any(String) },
      });
      expect(f.tracker.getTurnState(ctx.sessionId, retained)?.result).toBe(
        withAttempt ? "new key reply" : undefined,
      );
      expect(f.tracker.getCurrentState(ctx.sessionId)).toEqual(newer);
    },
  );

  it.each([
    { attemptTiming: "staged", settlementTiming: "during lookup" },
    { attemptTiming: "staged", settlementTiming: "after lookup" },
    { attemptTiming: "already observed", settlementTiming: "during lookup" },
    { attemptTiming: "already observed", settlementTiming: "after lookup" },
  ])(
    "uses the winning key's terminal reply ($attemptTiming attempt, settlement $settlementTiming)",
    async ({ attemptTiming, settlementTiming }) => {
      const { f, admitted, retained, newer, replayCtx, match } =
        await retainedReplayFixture();
      const oldKey = "agent:main:direct:old";
      const firstLookup = deferred<typeof match | undefined>(undefined);
      const secondLookup = deferred<typeof match | undefined>(undefined);
      f.sessionLookup
        .mockReturnValueOnce(firstLookup.promise)
        .mockReturnValueOnce(secondLookup.promise);
      const first = f.handlers.onBeforePromptBuild(admitted, replayCtx);
      await until(() => f.sessionLookup.mock.calls.length === 1);
      const second = f.handlers.onBeforePromptBuild(admitted, replayCtx);
      await until(() => f.sessionLookup.mock.calls.length === 2);

      const finalize = vi.spyOn(f.tracker, "finalizeTurnFromAgentEnd");
      const settle = () =>
        settleRun(
          f.handlers,
          { ...replayCtx, sessionKey: match.sessionKey },
          "terminal reply",
        );
      if (attemptTiming === "already observed") {
        firstLookup.resolve({ ...match, sessionKey: oldKey });
        await first;
      }
      await f.handlers.onAgentEnd(
        {
          success: true,
          messages: [{ role: "assistant", content: "old reply" }],
        },
        { ...replayCtx, sessionKey: oldKey },
      );
      if (settlementTiming === "during lookup") await settle();
      if (attemptTiming === "staged") {
        firstLookup.resolve({ ...match, sessionKey: oldKey });
        await first;
      }
      expect(f.turnAssociations.resolve(replayCtx.runId)?.sessionKey).toBe(
        oldKey,
      );
      expect(finalize).not.toHaveBeenCalled();

      secondLookup.resolve(match);
      await second;
      if (settlementTiming === "after lookup") await settle();

      expect(finalize).toHaveBeenCalledOnce();
      expect(f.tracker.getTurnState(ctx.sessionId, retained)).toMatchObject({
        result: "terminal reply",
        timestamps: { end: expect.any(String) },
      });
      expect(f.tracker.getCurrentState(ctx.sessionId)).toEqual(newer);
      await settle();
      expect(finalize).toHaveBeenCalledOnce();
    },
  );

  it.each(["during lookup", "after lookup"] as const)(
    "prefers the winning key's attempt over a later run-only attempt (%s)",
    async (settlementTiming) => {
      const { f, admitted, retained, newer, replayCtx, match } =
        await retainedReplayFixture();
      const oldKey = "agent:main:direct:old";
      const firstLookup = deferred<typeof match | undefined>(undefined);
      const secondLookup = deferred<typeof match | undefined>(undefined);
      f.sessionLookup
        .mockReturnValueOnce(firstLookup.promise)
        .mockReturnValueOnce(secondLookup.promise);
      const first = f.handlers.onBeforePromptBuild(admitted, replayCtx);
      await until(() => f.sessionLookup.mock.calls.length === 1);
      const second = f.handlers.onBeforePromptBuild(admitted, replayCtx);
      await until(() => f.sessionLookup.mock.calls.length === 2);

      const winning = { ...replayCtx, sessionKey: match.sessionKey };
      await f.handlers.onAgentEnd(
        {
          success: true,
          messages: [{ role: "assistant", content: "winning reply" }],
        },
        winning,
      );
      firstLookup.resolve({ ...match, sessionKey: oldKey });
      await first;
      expect(f.turnAssociations.resolve(replayCtx.runId)).toMatchObject({
        turnKey: retained,
        sessionKey: oldKey,
      });
      await f.handlers.onAgentEnd(
        {
          success: true,
          messages: [{ role: "assistant", content: "unidentified reply" }],
        },
        { runId: replayCtx.runId },
      );
      const settle = () => settleRun(f.handlers, winning, "terminal reply");
      if (settlementTiming === "during lookup") await settle();
      expect(
        f.tracker.getTurnState(ctx.sessionId, retained)?.timestamps?.end,
      ).toBeUndefined();

      secondLookup.resolve(match);
      await second;
      if (settlementTiming === "after lookup") await settle();

      expect(f.tracker.getTurnState(ctx.sessionId, retained)).toMatchObject({
        result: "winning reply",
        timestamps: { end: expect.any(String) },
      });
      expect(f.turnAssociations.resolve(replayCtx.runId)).toBeUndefined();
      expect(f.tracker.getCurrentState(ctx.sessionId)).toEqual(newer);
    },
  );

  it.each([
    { newerIdentity: "ID-only", settlementTiming: "during lookup" },
    { newerIdentity: "ID-only", settlementTiming: "after lookup" },
    { newerIdentity: "canonical", settlementTiming: "during lookup" },
    { newerIdentity: "canonical", settlementTiming: "after lookup" },
  ])(
    "uses the newer matching $newerIdentity attempt ($settlementTiming)",
    async ({ newerIdentity, settlementTiming }) => {
      const { f, admitted, retained, replayCtx, match } =
        await retainedReplayFixture();
      const lookup = deferred<typeof match | undefined>(undefined);
      f.sessionLookup.mockReturnValueOnce(lookup.promise);
      const pending = f.handlers.onBeforePromptBuild(admitted, replayCtx);
      await until(() => f.sessionLookup.mock.calls.length === 1);

      const canonical = { ...replayCtx, sessionKey: match.sessionKey };
      const [earlier, later] =
        newerIdentity === "ID-only"
          ? [canonical, replayCtx]
          : [replayCtx, canonical];
      const earlierReply =
        newerIdentity === "ID-only"
          ? "earlier canonical reply"
          : "earlier id-only reply";
      const laterReply =
        newerIdentity === "ID-only"
          ? "later id-only reply"
          : "later canonical reply";
      for (const [context, reply] of [
        [earlier, earlierReply],
        [later, laterReply],
      ] as const) {
        await f.handlers.onAgentEnd(
          { success: true, messages: [{ role: "assistant", content: reply }] },
          context,
        );
      }

      const settle = () => settleRun(f.handlers, canonical, "terminal reply");
      if (settlementTiming === "during lookup") await settle();
      expect(
        f.tracker.getTurnState(ctx.sessionId, retained)?.timestamps?.end,
      ).toBeUndefined();
      lookup.resolve(match);
      await pending;
      if (settlementTiming === "after lookup") await settle();

      expect(f.tracker.getTurnState(ctx.sessionId, retained)).toMatchObject({
        result: laterReply,
        timestamps: { end: expect.any(String) },
      });
      expect(f.turnAssociations.resolve(replayCtx.runId)).toBeUndefined();
    },
  );

  it.each([
    { identity: "ID-only", settlementTiming: "during lookup", runOnly: true },
    { identity: "ID-only", settlementTiming: "after lookup", runOnly: true },
    {
      identity: "unverified",
      settlementTiming: "during lookup",
      runOnly: true,
    },
    { identity: "unverified", settlementTiming: "after lookup", runOnly: true },
    { identity: "ID-only", settlementTiming: "during lookup", runOnly: false },
    {
      identity: "canonical",
      settlementTiming: "during lookup",
      runOnly: false,
    },
  ])(
    "applies $identity attempt priority in a full staged bucket ($settlementTiming, run-only: $runOnly)",
    async ({ identity, settlementTiming, runOnly }) => {
      const { f, admitted, retained, newer, replayCtx, match } =
        await retainedReplayFixture();
      const lookup = deferred<typeof match | undefined>(undefined);
      f.sessionLookup.mockReturnValueOnce(lookup.promise);
      const pending = f.handlers.onBeforePromptBuild(admitted, replayCtx);
      await until(() => f.sessionLookup.mock.calls.length === 1);

      const { runId } = replayCtx;
      const observe = (reply: string, context: PluginHookAgentContext) =>
        f.handlers.onAgentEnd(
          { success: true, messages: [{ role: "assistant", content: reply }] },
          context,
        );
      const firstKey = "agent:main:direct:nonmatching-0";
      const bucket = await captureCallbackBucket(`key:${firstKey}`, () =>
        observe("nonmatching reply", { runId, sessionKey: firstKey }),
      );
      for (let index = 1; index < 7; index++) {
        await observe("nonmatching reply", {
          runId,
          sessionKey: `agent:main:direct:nonmatching-${index}`,
        });
      }
      const lastKey = "agent:main:direct:nonmatching-7";
      if (runOnly) await observe("run-only reply", { runId });
      else await observe("nonmatching reply", { runId, sessionKey: lastKey });
      expect(bucket.size).toBe(8);

      await observe(
        identity === "ID-only" ? "verified id reply" : "unverified key reply",
        identity === "ID-only"
          ? replayCtx
          : {
              runId,
              sessionKey:
                identity === "unverified" ? lastKey : match.sessionKey,
            },
      );
      expect(bucket.size).toBe(8);
      if (identity === "ID-only") {
        const verified = bucket.get("");
        expect(verified).toMatchObject({
          ctx: { sessionId: replayCtx.sessionId },
        });
        await observe("later run-only reply", { runId });
        expect(bucket.get("")).toBe(verified);
      } else {
        const rejectedKey =
          identity === "unverified" ? lastKey : match.sessionKey;
        expect(bucket.has(`key:${rejectedKey}`)).toBe(false);
      }

      const settle = () =>
        settleRun(
          f.handlers,
          { ...replayCtx, sessionKey: match.sessionKey },
          identity === "unverified" ? undefined : "terminal reply",
        );
      if (settlementTiming === "during lookup") await settle();
      expect(
        f.tracker.getTurnState(ctx.sessionId, retained)?.timestamps?.end,
      ).toBeUndefined();
      lookup.resolve(match);
      await pending;
      if (settlementTiming === "after lookup") await settle();

      expect(f.tracker.getTurnState(ctx.sessionId, retained)).toMatchObject({
        result:
          identity === "ID-only"
            ? "verified id reply"
            : runOnly
              ? "run-only reply"
              : "terminal reply",
        timestamps: { end: expect.any(String) },
      });
      expect(bucket.has("")).toBe(runOnly || identity === "ID-only");
      expect(f.turnAssociations.resolve(runId)).toBeUndefined();
      expect(f.tracker.getCurrentState(ctx.sessionId)).toEqual(newer);
    },
  );

  it.each(["settlement", "attempt"] as const)(
    "preserves the canonical key-only %s in a full bucket during SDK lookup",
    async (callback) => {
      const { f, admitted, retained, newer, replayCtx, match } =
        await retainedReplayFixture();
      const lookup = deferred<typeof match | undefined>(undefined);
      f.sessionLookup.mockReturnValueOnce(lookup.promise);
      const pending = f.handlers.onBeforePromptBuild(admitted, replayCtx);
      await until(() => f.sessionLookup.mock.calls.length === 1);

      const { runId, sessionId } = replayCtx;
      const canonical = { runId, sessionKey: match.sessionKey };
      const record = (
        context: typeof canonical & { sessionId?: string },
        reply: string,
      ) =>
        callback === "settlement"
          ? settleRun(f.handlers, context, reply)
          : f.handlers.onAgentEnd(
              {
                success: true,
                messages: [{ role: "assistant", content: reply }],
              },
              context,
            );
      const slot = (key: string) =>
        callback === "attempt" ? `key:${key}` : key;
      const bucket = await captureCallbackBucket(slot(match.sessionKey), () =>
        record(canonical, "canonical reply"),
      );
      for (let index = 0; index < 7; index++) {
        await record(
          { runId, sessionKey: `agent:main:direct:nonmatching-${index}` },
          "nonmatching reply",
        );
      }
      expect(bucket.size).toBe(8);
      const conflictingKey = "agent:main:direct:conflicting";
      await record(
        { runId, sessionId, sessionKey: conflictingKey },
        "conflicting reply",
      );
      if (callback === "attempt")
        await settleRun(f.handlers, canonical, "terminal fallback");

      expect(
        f.tracker.getTurnState(sessionId, retained)?.timestamps?.end,
      ).toBeUndefined();
      lookup.resolve(match);
      await pending;

      expect(f.tracker.getTurnState(sessionId, retained)).toMatchObject({
        result: "canonical reply",
        timestamps: { end: expect.any(String) },
      });
      expect(bucket.size).toBe(8);
      expect(bucket.has(slot(match.sessionKey))).toBe(true);
      expect(bucket.has(slot(conflictingKey))).toBe(false);
      expect(f.tracker.getCurrentState(sessionId)).toEqual(newer);
    },
  );

  it.each(["settlement", "attempt"] as const)(
    "preserves the canonical key-only %s in a full bucket while waiting for the working set",
    async (callback) => {
      const f = fixture();
      const workingSet = deferred(["fixture"]);
      f.getWorkingSetSkills.mockReturnValueOnce(workingSet.promise);
      const admitted = { ...event, currentUserMessageId: "host-key" };
      const pending = f.handlers.onBeforePromptBuild(admitted, ctx);
      await until(() => f.getWorkingSetSkills.mock.calls.length === 1);

      const { runId, sessionId, sessionKey } = ctx;
      const canonical = { runId, sessionKey };
      const record = (
        context: typeof canonical & { sessionId?: string },
        reply: string,
      ) =>
        callback === "settlement"
          ? settleRun(f.handlers, context, reply)
          : f.handlers.onAgentEnd(
              {
                success: true,
                messages: [{ role: "assistant", content: reply }],
              },
              context,
            );
      const slot = callback === "attempt" ? `key:${sessionKey}` : sessionKey;
      const bucket = await captureCallbackBucket(slot, () =>
        record(canonical, "canonical reply"),
      );
      for (let index = 0; index < 7; index++) {
        await record(
          { runId, sessionKey: `agent:main:direct:nonmatching-${index}` },
          "nonmatching reply",
        );
      }
      expect(bucket.size).toBe(8);
      const conflictingKey = "agent:main:direct:conflicting";
      await record(
        { runId, sessionId, sessionKey: conflictingKey },
        "conflicting reply",
      );
      if (callback === "attempt")
        await settleRun(f.handlers, canonical, "terminal fallback");

      expect(f.tracker.getCurrentState(sessionId)).toBeUndefined();
      workingSet.resolve(["fixture"]);
      await pending;

      expect(f.tracker.getCurrentState(sessionId)).toMatchObject({
        result: "canonical reply",
        timestamps: { end: expect.any(String) },
      });
      expect(bucket.size).toBe(8);
      expect(bucket.has(slot)).toBe(true);
      expect(
        bucket.has(
          callback === "attempt" ? `key:${conflictingKey}` : conflictingKey,
        ),
      ).toBe(false);
    },
  );

  it.each(["run-only", "ID-only"] as const)(
    "admits a newly supplied host key to a full staged attempt bucket with a %s slot",
    async (keyless) => {
      const f = fixture();
      const admitted = { ...event, currentUserMessageId: "host-key-rebuild" };
      const lookup =
        deferred<Awaited<ReturnType<typeof f.sessionLookup>>>(undefined);
      f.sessionLookup.mockReturnValueOnce(lookup.promise);
      const first = f.handlers.onBeforePromptBuild(admitted, {
        ...ctx,
        sessionKey: undefined,
      });
      await until(() => f.sessionLookup.mock.calls.length === 1);

      const { runId, sessionId, sessionKey } = ctx;
      const observe = (context: PluginHookAgentContext, reply: string) =>
        f.handlers.onAgentEnd(
          { success: true, messages: [{ role: "assistant", content: reply }] },
          context,
        );
      const firstKey = "agent:main:direct:nonmatching-0";
      const bucket = await captureCallbackBucket(`key:${firstKey}`, () =>
        observe({ runId, sessionKey: firstKey }, "nonmatching reply"),
      );
      for (let index = 1; index < 7; index++) {
        await observe(
          { runId, sessionKey: `agent:main:direct:nonmatching-${index}` },
          "nonmatching reply",
        );
      }
      await observe(
        keyless === "ID-only" ? { runId, sessionId } : { runId },
        "keyless reply",
      );
      expect(bucket.size).toBe(8);

      const workingSet = deferred(["fixture"]);
      f.getWorkingSetSkills.mockReturnValueOnce(workingSet.promise);
      const second = f.handlers.onBeforePromptBuild(admitted, ctx);
      await observe({ runId, sessionKey }, "canonical reply");
      expect(bucket.size).toBe(8);
      expect(bucket.has("")).toBe(true);
      expect(bucket.has(`key:${sessionKey}`)).toBe(true);
      await until(() => f.getWorkingSetSkills.mock.calls.length === 1);
      await settleRun(f.handlers, { runId, sessionKey }, "terminal fallback");

      workingSet.resolve(["fixture"]);
      await second;
      lookup.resolve({
        sessionKey: "agent:main:direct:older-sdk",
        entry: { sessionId },
      });
      await first;
      expect(f.tracker.getCurrentState(sessionId)).toMatchObject({
        result: "canonical reply",
        timestamps: { end: expect.any(String) },
      });
    },
  );

  it.each(["run-only", "ID-only"] as const)(
    "admits SDK-verified callbacks to full pending buckets after lookup resolves while preserving a %s slot",
    async (keyless) => {
      const f = fixture();
      const sdkKey = "agent:main:discord:direct:sdk-verified";
      const lookup =
        deferred<Awaited<ReturnType<typeof f.sessionLookup>>>(undefined);
      const workingSet = deferred(["fixture"]);
      f.sessionLookup.mockReturnValueOnce(lookup.promise);
      f.getWorkingSetSkills.mockReturnValueOnce(workingSet.promise);
      const admitted = {
        ...event,
        currentUserMessageId: `sdk-verified-${keyless}`,
      };
      const pending = f.handlers.onBeforePromptBuild(admitted, {
        ...ctx,
        sessionKey: undefined,
      });
      await until(() => f.sessionLookup.mock.calls.length === 1);

      const { runId, sessionId } = ctx;
      lookup.resolve({ sessionKey: sdkKey, entry: { sessionId } });
      await until(() => f.getWorkingSetSkills.mock.calls.length === 1);

      const observe = (context: PluginHookAgentContext, reply: string) =>
        f.handlers.onAgentEnd(
          { success: true, messages: [{ role: "assistant", content: reply }] },
          context,
        );
      const firstKey = "agent:main:direct:nonmatching-0";
      const attemptBucket = await captureCallbackBucket(`key:${firstKey}`, () =>
        observe({ runId, sessionKey: firstKey }, "nonmatching attempt"),
      );
      for (let index = 1; index < 7; index++) {
        await observe(
          { runId, sessionKey: `agent:main:direct:nonmatching-${index}` },
          "nonmatching attempt",
        );
      }
      await observe(
        keyless === "ID-only" ? { runId, sessionId } : { runId },
        "keyless attempt",
      );
      expect(attemptBucket.size).toBe(8);

      const settlementBucket = await captureCallbackBucket(firstKey, () =>
        settleRun(f.handlers, { runId, sessionKey: firstKey }, "nonmatching"),
      );
      for (let index = 1; index < 8; index++) {
        await settleRun(
          f.handlers,
          { runId, sessionKey: `agent:main:direct:nonmatching-${index}` },
          "nonmatching",
        );
      }
      expect(settlementBucket.size).toBe(8);

      await observe(
        { runId, sessionId, sessionKey: sdkKey },
        "sdk verified reply",
      );
      await settleRun(
        f.handlers,
        { runId, sessionId, sessionKey: sdkKey },
        "sdk terminal fallback",
      );
      const conflictingKey = "agent:main:direct:conflicting";
      await observe(
        { runId, sessionId, sessionKey: conflictingKey },
        "conflicting attempt",
      );
      await settleRun(
        f.handlers,
        { runId, sessionId, sessionKey: conflictingKey },
        "conflicting settlement",
      );

      expect(attemptBucket.size).toBe(8);
      expect(attemptBucket.has("")).toBe(true);
      expect(attemptBucket.has(`key:${sdkKey}`)).toBe(true);
      expect(attemptBucket.has(`key:${conflictingKey}`)).toBe(false);
      expect(settlementBucket.size).toBe(8);
      expect(settlementBucket.has(sdkKey)).toBe(true);
      expect(settlementBucket.has(conflictingKey)).toBe(false);
      expect(f.tracker.getCurrentState(sessionId)).toBeUndefined();

      workingSet.resolve(["fixture"]);
      await pending;

      expect(f.tracker.getCurrentState(sessionId)).toMatchObject({
        result: "sdk verified reply",
        timestamps: { end: expect.any(String) },
      });
    },
  );
});
