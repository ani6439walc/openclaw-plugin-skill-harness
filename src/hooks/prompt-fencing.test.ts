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
import { MAX_PROMPT_HOOK_TIMEOUT_MS } from "./prompt-budget.js";
import type { PluginHookAgentContext } from "./types.js";
import { emitAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";

vi.mock("openclaw/plugin-sdk/agent-harness-runtime", () => ({
  emitAgentEvent: vi.fn(),
}));
describe("native admission fencing", () => {
  it("keeps a newer host key authoritative over a resolved SDK key in full pending buckets", async () => {
    const f = fixture();
    const sdkKey = "agent:main:discord:direct:sdk-superseded";
    const hostKey = "agent:main:discord:direct:host-authoritative";
    const lookup =
      deferred<Awaited<ReturnType<typeof f.sessionLookup>>>(undefined);
    const workingSet = deferred(["fixture"]);
    f.sessionLookup.mockReturnValueOnce(lookup.promise);
    f.getWorkingSetSkills.mockReturnValueOnce(workingSet.promise);
    const admitted = { ...event, currentUserMessageId: "host-over-sdk" };
    const first = f.handlers.onBeforePromptBuild(admitted, {
      ...ctx,
      sessionKey: undefined,
    });
    await until(() => f.sessionLookup.mock.calls.length === 1);

    const { runId, sessionId } = ctx;
    lookup.resolve({ sessionKey: sdkKey, entry: { sessionId } });
    await until(() => f.getWorkingSetSkills.mock.calls.length === 1);

    const secondWorkingSet = deferred(["fixture"]);
    f.getWorkingSetSkills.mockReturnValueOnce(secondWorkingSet.promise);
    const second = f.handlers.onBeforePromptBuild(admitted, {
      ...ctx,
      sessionKey: hostKey,
    });

    const observe = (context: PluginHookAgentContext, reply: string) =>
      f.handlers.onAgentEnd(
        { success: true, messages: [{ role: "assistant", content: reply }] },
        context,
      );
    const firstKey = "agent:main:direct:nonmatching-0";
    const attemptBucket = await captureCallbackBucket(`key:${firstKey}`, () =>
      observe({ runId, sessionKey: firstKey }, "nonmatching attempt"),
    );
    for (let index = 1; index < 8; index++) {
      await observe(
        { runId, sessionKey: `agent:main:direct:nonmatching-${index}` },
        "nonmatching attempt",
      );
    }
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

    await observe(
      { runId, sessionId, sessionKey: hostKey },
      "host authoritative reply",
    );
    await settleRun(
      f.handlers,
      { runId, sessionId, sessionKey: hostKey },
      "host terminal fallback",
    );
    await observe(
      { runId, sessionId, sessionKey: sdkKey },
      "stale sdk attempt",
    );
    await settleRun(
      f.handlers,
      { runId, sessionId, sessionKey: sdkKey },
      "stale sdk settlement",
    );

    expect(attemptBucket.size).toBe(8);
    expect(attemptBucket.has(`key:${hostKey}`)).toBe(true);
    expect(attemptBucket.has(`key:${sdkKey}`)).toBe(false);
    expect(settlementBucket.size).toBe(8);
    expect(settlementBucket.has(hostKey)).toBe(true);
    expect(settlementBucket.has(sdkKey)).toBe(false);

    workingSet.resolve(["fixture"]);
    secondWorkingSet.resolve(["fixture"]);
    await Promise.all([first, second]);

    expect(f.tracker.getCurrentState(sessionId)).toMatchObject({
      result: "host authoritative reply",
      timestamps: { end: expect.any(String) },
    });
  });

  it.each(["settlement", "attempt"] as const)(
    "does not let an earlier replay alias's SDK lookup evict another replay alias's canonical %s before its own lookup resolves",
    async (callback) => {
      const { f, admitted, retained, newer, replayCtx } =
        await retainedReplayFixture();
      const firstLookup =
        deferred<Awaited<ReturnType<typeof f.sessionLookup>>>(undefined);
      const secondLookup =
        deferred<Awaited<ReturnType<typeof f.sessionLookup>>>(undefined);
      f.sessionLookup
        .mockReturnValueOnce(firstLookup.promise)
        .mockReturnValueOnce(secondLookup.promise);

      const { sessionId } = replayCtx;
      const olderKey = "agent:main:discord:direct:replay-older-sdk";
      const newerKey = "agent:main:discord:direct:replay-newer-sdk";
      const runA = "replay-alias-a";
      const runB = "replay-alias-b";

      const first = f.handlers.onBeforePromptBuild(admitted, {
        ...replayCtx,
        runId: runA,
      });
      await until(() => f.sessionLookup.mock.calls.length === 1);
      firstLookup.resolve({ sessionKey: olderKey, entry: { sessionId } });
      await first;

      const second = f.handlers.onBeforePromptBuild(admitted, {
        ...replayCtx,
        runId: runB,
      });
      await until(() => f.sessionLookup.mock.calls.length === 2);

      const canonical = { runId: runB, sessionKey: newerKey };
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
      const bucket = await captureCallbackBucket(slot(newerKey), () =>
        record(canonical, "alias b canonical reply"),
      );
      for (let index = 0; index < 7; index++) {
        await record(
          { runId: runB, sessionKey: `agent:main:direct:nonmatching-${index}` },
          "nonmatching reply",
        );
      }
      expect(bucket.size).toBe(8);

      await record(
        { runId: runB, sessionId, sessionKey: olderKey },
        "alias a stale sdk reply",
      );
      if (callback === "attempt")
        await settleRun(f.handlers, canonical, "terminal fallback");

      expect(bucket.size).toBe(8);
      expect(bucket.has(slot(newerKey))).toBe(true);
      expect(bucket.has(slot(olderKey))).toBe(false);

      secondLookup.resolve({ sessionKey: newerKey, entry: { sessionId } });
      await second;

      expect(f.tracker.getTurnState(sessionId, retained)).toMatchObject({
        result: "alias b canonical reply",
        timestamps: { end: expect.any(String) },
      });
      expect(f.tracker.getCurrentState(sessionId)).toEqual(newer);
    },
  );

  it.each(["sdk-hit", "lookup-miss"] as const)(
    "keeps an earlier replay alias's own %s key through binding after a later sibling resolves a different SDK key",
    async (outcome) => {
      const { f, admitted, retained, newer, replayCtx } =
        await retainedReplayFixture();
      const firstLookup =
        deferred<Awaited<ReturnType<typeof f.sessionLookup>>>(undefined);
      const siblingLookup =
        deferred<Awaited<ReturnType<typeof f.sessionLookup>>>(undefined);
      f.sessionLookup
        .mockReturnValueOnce(firstLookup.promise)
        .mockReturnValueOnce(siblingLookup.promise);

      const { sessionId } = replayCtx;
      const persistedKey = f.tracker.getNativeTurnIdentity(
        sessionId,
        ctx.agentId,
        admitted.currentUserMessageId,
      )?.sessionKey;
      expect(persistedKey).toBe(ctx.sessionKey);
      const aliasKey =
        outcome === "sdk-hit"
          ? "agent:main:discord:direct:alias-b-own-sdk"
          : persistedKey!;
      const siblingKey = "agent:main:discord:direct:sibling-later-sdk";
      const runB = "replay-alias-b-first";
      const runSibling = "replay-alias-sibling-later";

      const aliasB = f.handlers.onBeforePromptBuild(admitted, {
        ...replayCtx,
        runId: runB,
      });
      await until(() => f.sessionLookup.mock.calls.length === 1);

      const sibling = f.handlers.onBeforePromptBuild(admitted, {
        ...replayCtx,
        runId: runSibling,
      });
      await until(() => f.sessionLookup.mock.calls.length === 2);

      // Later sibling resolves first with a different SDK key.
      siblingLookup.resolve({ sessionKey: siblingKey, entry: { sessionId } });
      await sibling;

      // Alias B receives its own settlement under its own SDK or persisted key.
      await settleRun(
        f.handlers,
        { runId: runB, sessionKey: aliasKey },
        `alias b ${outcome} reply`,
      );
      expect(
        f.tracker.getTurnState(sessionId, retained)?.timestamps?.end,
      ).toBeUndefined();

      firstLookup.resolve(
        outcome === "sdk-hit"
          ? { sessionKey: aliasKey, entry: { sessionId } }
          : undefined,
      );
      await aliasB;

      expect(f.tracker.getTurnState(sessionId, retained)).toMatchObject({
        result: `alias b ${outcome} reply`,
        timestamps: { end: expect.any(String) },
      });
      expect(f.tracker.getCurrentState(sessionId)).toEqual(newer);
    },
  );

  it("publishes a sibling run's newer host key before yielding so earlier SDK callbacks cannot evict it", async () => {
    const f = fixture();
    const sdkKey = "agent:main:discord:direct:sdk-before-sibling-host";
    const hostKey = "agent:main:discord:direct:sibling-host-before-yield";
    const lookup =
      deferred<Awaited<ReturnType<typeof f.sessionLookup>>>(undefined);
    const workingSet = deferred(["fixture"]);
    f.sessionLookup.mockReturnValueOnce(lookup.promise);
    f.getWorkingSetSkills.mockReturnValueOnce(workingSet.promise);
    const admitted = {
      ...event,
      currentUserMessageId: "sibling-host-before-yield",
    };
    const firstRunId = "run-sdk-first";
    const first = f.handlers.onBeforePromptBuild(admitted, {
      ...ctx,
      runId: firstRunId,
      sessionKey: undefined,
    });
    await until(() => f.sessionLookup.mock.calls.length === 1);

    const { sessionId } = ctx;
    lookup.resolve({ sessionKey: sdkKey, entry: { sessionId } });
    await until(() => f.getWorkingSetSkills.mock.calls.length === 1);

    const observe = (context: PluginHookAgentContext, reply: string) =>
      f.handlers.onAgentEnd(
        { success: true, messages: [{ role: "assistant", content: reply }] },
        context,
      );
    const attemptBucket = await captureCallbackBucket(`key:${hostKey}`, () =>
      observe({ runId: firstRunId, sessionKey: hostKey }, "sibling host reply"),
    );
    for (let index = 0; index < 7; index++) {
      await observe(
        {
          runId: firstRunId,
          sessionKey: `agent:main:direct:nonmatching-${index}`,
        },
        "nonmatching attempt",
      );
    }
    const settlementBucket = await captureCallbackBucket(hostKey, () =>
      settleRun(
        f.handlers,
        { runId: firstRunId, sessionKey: hostKey },
        "sibling host terminal fallback",
      ),
    );
    for (let index = 0; index < 7; index++) {
      await settleRun(
        f.handlers,
        {
          runId: firstRunId,
          sessionKey: `agent:main:direct:nonmatching-${index}`,
        },
        "nonmatching settlement",
      );
    }
    expect(attemptBucket.size).toBe(8);
    expect(settlementBucket.size).toBe(8);

    const siblingWorkingSet = deferred(["fixture"]);
    f.getWorkingSetSkills.mockReturnValueOnce(siblingWorkingSet.promise);
    // Start the sibling with a newer host key, then deliver both callbacks
    // synchronously before its first await can resume.
    const sibling = f.handlers.onBeforePromptBuild(admitted, {
      ...ctx,
      runId: "run-host-sibling",
      sessionKey: hostKey,
    });
    const staleAttempt = observe(
      { runId: firstRunId, sessionId, sessionKey: sdkKey },
      "stale sdk attempt",
    );
    const staleSettlement = settleRun(
      f.handlers,
      { runId: firstRunId, sessionId, sessionKey: sdkKey },
      "stale sdk settlement",
    );
    await Promise.all([staleAttempt, staleSettlement]);

    expect(attemptBucket.size).toBe(8);
    expect(attemptBucket.has(`key:${hostKey}`)).toBe(true);
    expect(attemptBucket.has(`key:${sdkKey}`)).toBe(false);
    expect(settlementBucket.size).toBe(8);
    expect(settlementBucket.has(hostKey)).toBe(true);
    expect(settlementBucket.has(sdkKey)).toBe(false);

    workingSet.resolve(["fixture"]);
    siblingWorkingSet.resolve(["fixture"]);
    await Promise.all([first, sibling]);

    expect(f.tracker.getCurrentState(sessionId)).toMatchObject({
      result: "sibling host reply",
      timestamps: { end: expect.any(String) },
    });
  });

  it("admits a verified settlement to a full staged bucket", async () => {
    const { f, admitted, retained, replayCtx, match } =
      await retainedReplayFixture();
    const lookup = deferred<typeof match | undefined>(undefined);
    f.sessionLookup.mockReturnValueOnce(lookup.promise);
    const pending = f.handlers.onBeforePromptBuild(admitted, replayCtx);
    await until(() => f.sessionLookup.mock.calls.length === 1);

    const { runId } = replayCtx;
    for (let index = 0; index < 7; index++) {
      await settleRun(f.handlers, {
        runId,
        sessionKey: `agent:main:direct:nonmatching-${index}`,
      });
    }
    const lastKey = "agent:main:direct:nonmatching-7";
    const bucket = await captureCallbackBucket(lastKey, () =>
      settleRun(f.handlers, { runId, sessionKey: lastKey }),
    );
    expect(bucket.size).toBe(8);
    await settleRun(f.handlers, replayCtx, "verified settlement reply");
    expect(bucket.size).toBe(8);
    expect(
      f.tracker.getTurnState(ctx.sessionId, retained)?.timestamps?.end,
    ).toBeUndefined();
    lookup.resolve(match);
    await pending;

    expect(f.tracker.getTurnState(ctx.sessionId, retained)).toMatchObject({
      result: "verified settlement reply",
      timestamps: { end: expect.any(String) },
    });
  });

  it("admits a verified attempt to a full observed bucket with run-only fallback", async () => {
    const { f, admitted, retained, replayCtx, match } =
      await retainedReplayFixture();
    const canonical = { ...replayCtx, sessionKey: match.sessionKey };
    await f.handlers.onBeforePromptBuild(admitted, canonical);

    const observe = (reply: string, context: PluginHookAgentContext) =>
      f.handlers.onAgentEnd(
        { success: true, messages: [{ role: "assistant", content: reply }] },
        context,
      );
    await observe("canonical key reply", canonical);
    const bucket = await captureCallbackBucket("run-only", () =>
      observe("run-only reply", { runId: replayCtx.runId }),
    );
    const canonicalAttempt = bucket.get(`key:${match.sessionKey}`);
    expect(canonicalAttempt).toBeDefined();
    // A stable binding has fewer than seven distinct compatible identity slots.
    // Seed compatible entries to exercise fallback eviction after stale-key eviction has no candidates.
    for (let index = 0; index < 6; index++)
      bucket.set(`key:compatible-${index}`, canonicalAttempt);
    expect(bucket.size).toBe(8);

    await observe("verified id reply", replayCtx);
    expect(bucket.size).toBe(8);
    await settleRun(f.handlers, canonical);

    expect(f.tracker.getTurnState(ctx.sessionId, retained)).toMatchObject({
      result: "verified id reply",
      timestamps: { end: expect.any(String) },
    });
    expect(bucket.has("run-only")).toBe(false);
  });

  it.each(["during lookup", "after lookup"] as const)(
    "keeps the staged reply when the bound key matches the settlement (%s)",
    async (settlementTiming) => {
      const { f, admitted, retained, replayCtx, match } =
        await retainedReplayFixture();
      const firstLookup = deferred<typeof match | undefined>(undefined);
      const secondLookup = deferred<typeof match | undefined>(undefined);
      f.sessionLookup
        .mockReturnValueOnce(firstLookup.promise)
        .mockReturnValueOnce(secondLookup.promise);
      const first = f.handlers.onBeforePromptBuild(admitted, replayCtx);
      await until(() => f.sessionLookup.mock.calls.length === 1);
      const second = f.handlers.onBeforePromptBuild(admitted, replayCtx);
      await until(() => f.sessionLookup.mock.calls.length === 2);
      const current = { ...replayCtx, sessionKey: match.sessionKey };
      await f.handlers.onAgentEnd(
        {
          success: true,
          messages: [{ role: "assistant", content: "matching reply" }],
        },
        current,
      );
      const settle = () => settleRun(f.handlers, current, "terminal reply");
      firstLookup.resolve(match);
      await first;
      if (settlementTiming === "during lookup") await settle();
      secondLookup.resolve(
        settlementTiming === "during lookup"
          ? { ...match, sessionKey: "agent:main:direct:later" }
          : match,
      );
      await second;
      if (settlementTiming === "after lookup") await settle();

      expect(f.tracker.getTurnState(ctx.sessionId, retained)).toMatchObject({
        result: "matching reply",
        timestamps: { end: expect.any(String) },
      });
      expect(f.turnAssociations.resolve(replayCtx.runId)).toBeUndefined();
    },
  );

  it("uses a later matching staged attempt over an earlier attempt from another run", async () => {
    const { f, admitted, retained, replayCtx, match } =
      await retainedReplayFixture();
    const earlier = {
      ...replayCtx,
      runId: "earlier-run",
      sessionKey: match.sessionKey,
    };
    await f.handlers.onBeforePromptBuild(admitted, earlier);
    await f.handlers.onAgentEnd(
      {
        success: true,
        messages: [{ role: "assistant", content: "earlier reply" }],
      },
      earlier,
    );

    const lookup = deferred<typeof match | undefined>(undefined);
    f.sessionLookup.mockReturnValueOnce(lookup.promise);
    const pending = f.handlers.onBeforePromptBuild(admitted, replayCtx);
    await until(() => f.sessionLookup.mock.calls.length === 1);
    const current = { ...replayCtx, sessionKey: match.sessionKey };
    await f.handlers.onAgentEnd(
      {
        success: true,
        messages: [{ role: "assistant", content: "later reply" }],
      },
      current,
    );
    await settleRun(f.handlers, current);
    lookup.resolve(match);
    await pending;

    expect(f.tracker.getTurnState(ctx.sessionId, retained)).toMatchObject({
      result: "later reply",
      timestamps: { end: expect.any(String) },
    });
  });

  it.each(["settlement", "attempt"] as const)(
    "preserves a staged ID-only %s when an identity-free callback follows",
    async (callback) => {
      const { f, admitted, retained, replayCtx, match } =
        await retainedReplayFixture();
      const lookup = deferred<typeof match | undefined>(undefined);
      f.sessionLookup.mockReturnValueOnce(lookup.promise);
      const pending = f.handlers.onBeforePromptBuild(admitted, replayCtx);
      await until(() => f.sessionLookup.mock.calls.length === 1);
      const finalize = vi.spyOn(f.tracker, "finalizeTurnFromAgentEnd");
      const anonymous = { ...replayCtx, sessionId: undefined };
      if (callback === "settlement") {
        await settleRun(f.handlers, replayCtx, "valid reply");
        await settleRun(f.handlers, anonymous, "unidentified reply");
      } else {
        for (const [context, reply] of [
          [replayCtx, "valid reply"],
          [anonymous, "unidentified reply"],
        ] as const) {
          await f.handlers.onAgentEnd(
            {
              success: true,
              messages: [{ role: "assistant", content: reply }],
            },
            context,
          );
        }
        await settleRun(f.handlers, replayCtx);
      }
      expect(finalize).not.toHaveBeenCalled();
      lookup.resolve(match);
      await pending;

      expect(finalize).toHaveBeenCalledOnce();
      expect(f.tracker.getTurnState(ctx.sessionId, retained)).toMatchObject({
        result: "valid reply",
        timestamps: { end: expect.any(String) },
      });
      expect(f.turnAssociations.resolve(replayCtx.runId)).toBeUndefined();
    },
  );

  it.each(["current", "history"] as const)(
    "keeps a finalized legacy run from %s terminal after reload",
    async (location) => {
      const before = fixture();
      await before.handlers.onBeforePromptBuild(event, ctx);
      await before.handlers.onAgentEnd({ messages: [], success: true }, ctx);
      await settleRun(before.handlers, ctx);
      if (location === "history")
        await before.handlers.onBeforePromptBuild(event, {
          ...ctx,
          runId: "second",
        });
      const current = before.tracker.getCurrentState(ctx.sessionId);
      await before.handlers.disposePromptWork();
      const after = fixture(before.root);
      after.sessionLookup.mockResolvedValue(undefined);
      const warn = vi.spyOn(logger, "warn");
      await after.handlers.onBeforePromptBuild(event, {
        ...ctx,
        sessionKey: "",
      });
      expect(after.turnAssociations.hasRun(ctx.runId)).toBe(true);
      expect(after.turnAssociations.resolve(ctx.runId)).toBeUndefined();
      expect(after.search).not.toHaveBeenCalled();
      expect(after.selector).not.toHaveBeenCalled();
      expect(after.tracker.getCurrentState(ctx.sessionId)).toEqual(current);
      expect(
        warn.mock.calls.some(([message]) =>
          message.startsWith("before_prompt_build hook error"),
        ),
      ).toBe(false);
    },
  );

  it("keeps a deadline cancellation terminal across same-admission rebuilds", async () => {
    const f = fixture();
    const selection = deferred<typeof selected>(selected);
    f.selector.mockReturnValue(selection.promise);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const admitted = { ...event, currentUserMessageId: "admission-a" };
    const first = f.handlers.onBeforePromptBuild(admitted, ctx);
    await until(() => f.selector.mock.calls.length === 1);
    await vi.advanceTimersByTimeAsync(MAX_PROMPT_HOOK_TIMEOUT_MS + 1);
    expect((await first)?.prependContext).toBeUndefined();
    expect(
      (
        await f.handlers.onBeforePromptBuild(admitted, {
          ...ctx,
          runId: "rebuild",
        })
      )?.prependContext,
    ).toBeUndefined();
    expect(f.selector).toHaveBeenCalledTimes(1);
    selection.resolve(selected);
  });

  it("keeps equal text independent for distinct admissions without run IDs", async () => {
    const f = fixture();
    const callCtx = { ...ctx, runId: undefined };
    await f.handlers.onBeforePromptBuild(
      { ...event, currentUserMessageId: "admission-a" },
      callCtx,
    );
    const firstTurn = f.tracker.getCurrentState("session")?.turnKey;
    await f.handlers.onBeforePromptBuild(
      { ...event, currentUserMessageId: "admission-b" },
      callCtx,
    );
    expect(f.selector).toHaveBeenCalledTimes(2);
    expect(f.tracker.getCurrentState("session")?.turnKey).not.toBe(firstTurn);
  });

  it("shares completed selection across run IDs of one admission", async () => {
    const f = fixture();
    const admitted = { ...event, currentUserMessageId: "admission-a" };
    const first = await f.handlers.onBeforePromptBuild(admitted, ctx);
    const firstTurn = f.tracker.getCurrentState("session")?.turnKey;
    const second = await f.handlers.onBeforePromptBuild(admitted, {
      ...ctx,
      runId: "rebuilt-run",
    });
    expect(second?.prependContext).toEqual(first?.prependContext);
    expect(f.selector).toHaveBeenCalledTimes(1);
    expect(f.search).toHaveBeenCalledTimes(1);
    expect(f.tracker.getCurrentState("session")?.turnKey).toBe(firstTurn);
  });

  it("does not retry terminal selection failure when the same admission gets a new run ID", async () => {
    const f = fixture();
    f.selector.mockRejectedValue(new Error("selection failed"));
    const admitted = { ...event, currentUserMessageId: "admission-a" };
    await f.handlers.onBeforePromptBuild(admitted, ctx);
    await f.handlers.onBeforePromptBuild(admitted, {
      ...ctx,
      runId: "rebuilt-run",
    });
    expect(f.selector).toHaveBeenCalledTimes(1);
  });

  it("keeps distinct admissions independent even when they share a run ID", async () => {
    const f = fixture();
    await f.handlers.onBeforePromptBuild(
      { ...event, currentUserMessageId: "admission-a" },
      ctx,
    );
    const firstTurn = f.tracker.getCurrentState("session")?.turnKey;
    await f.handlers.onBeforePromptBuild(
      { ...event, currentUserMessageId: "admission-b" },
      ctx,
    );
    expect(f.selector).toHaveBeenCalledTimes(2);
    expect(f.tracker.getCurrentState("session")?.turnKey).not.toBe(firstTurn);
  });
});

describe("asynchronous prompt identity", () => {
  const admitted = { ...event, currentUserMessageId: "admission-a" };
  const noKey = { ...ctx, sessionKey: undefined };
  const match = {
    sessionKey: ctx.sessionKey,
    entry: { sessionId: ctx.sessionId },
  };

  it("skips SDK lookup when the canonical key is supplied", async () => {
    const f = fixture();
    await f.handlers.onBeforePromptBuild(admitted, ctx);
    expect(f.sessionLookup).not.toHaveBeenCalled();
    expect(f.listSessionEntries).not.toHaveBeenCalled();
  });

  it("shares one pending lookup across rebuilds of the same admission", async () => {
    const f = fixture();
    const lookup = deferred<typeof match | undefined>(match);
    f.sessionLookup.mockReturnValue(lookup.promise);
    const first = f.handlers.onBeforePromptBuild(admitted, noKey);
    await until(() => f.sessionLookup.mock.calls.length === 1);
    const second = f.handlers.onBeforePromptBuild(admitted, {
      ...noKey,
      runId: "rebuild",
    });
    await Promise.resolve();
    lookup.resolve(match);
    const [one, two] = await Promise.all([first, second]);
    expect(one?.prependContext).toContain("\n- fixture: Fixture skill.");
    expect(two?.prependContext).toEqual(one?.prependContext);
    expect(f.sessionLookup).toHaveBeenCalledExactlyOnceWith({
      agentId: "main",
      sessionId: "session",
    });
    expect(f.selector).toHaveBeenCalledTimes(1);
    expect(f.listSessionEntries).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "settles a current admission on its rebuilt run during lookup (attempt: %s)",
    async (withAttempt) => {
      const f = fixture();
      await f.handlers.onBeforePromptBuild(admitted, ctx);
      const turnKey = f.tracker.getCurrentState(ctx.sessionId)!.turnKey!;
      const rebuild = { ...noKey, runId: "rebuild" };
      const lookup = deferred<typeof match | undefined>(undefined);
      f.sessionLookup.mockReturnValueOnce(lookup.promise);
      const finalize = vi.spyOn(f.tracker, "finalizeTurnFromAgentEnd");
      const warn = vi.spyOn(logger, "warn");
      const pending = f.handlers.onBeforePromptBuild(admitted, rebuild);
      await until(() => f.sessionLookup.mock.calls.length === 1);
      if (withAttempt)
        await f.handlers.onAgentEnd(
          {
            success: true,
            messages: [{ role: "assistant", content: "rebuilt reply" }],
          },
          rebuild,
        );
      await settleRun(f.handlers, rebuild);
      expect(finalize).not.toHaveBeenCalled();
      lookup.resolve(match);
      const result = await pending;

      expect(result?.appendSystemContext).toContain("### Working set skills");
      expect(result?.prependContext).toBeUndefined();
      expect(warn).not.toHaveBeenCalledWith(
        expect.stringContaining("before_prompt_build hook error"),
      );
      expect(finalize).toHaveBeenCalledOnce();
      expect(f.tracker.getCurrentState(ctx.sessionId)).toMatchObject({
        turnKey,
        timestamps: { end: expect.any(String) },
      });
      expect(f.tracker.getCurrentState(ctx.sessionId)?.result).toBe(
        withAttempt ? "rebuilt reply" : undefined,
      );
      expect(f.turnAssociations.hasRun(rebuild.runId)).toBe(true);
      expect(f.turnAssociations.resolve(rebuild.runId)).toBeUndefined();
      expect(f.turnAssociations.resolve(ctx.runId)).toBeUndefined();
      await settleRun(f.handlers, rebuild);
      expect(finalize).toHaveBeenCalledOnce();
      expect(f.selector).toHaveBeenCalledOnce();
    },
  );

  it.each(["during lookup", "after lookup"] as const)(
    "settles a rebuilt current admission excluded by chat scope (%s)",
    async (settlementTiming) => {
      const f = fixture();
      await f.handlers.onBeforePromptBuild(admitted, ctx);
      const turnKey = f.tracker.getCurrentState(ctx.sessionId)!.turnKey!;
      const rebuild = { ...noKey, runId: "rebuild" };
      const lookup = deferred<typeof match | undefined>(undefined);
      f.sessionLookup.mockReturnValueOnce(lookup.promise);
      const finalize = vi.spyOn(f.tracker, "finalizeTurnFromAgentEnd");
      const warn = vi.spyOn(logger, "warn");
      const pending = f.handlers.onBeforePromptBuild(admitted, rebuild);
      await until(() => f.sessionLookup.mock.calls.length === 1);
      f.setConfig(
        resolveConfig({ routing: { scope: { chatTypes: ["group"] } } }),
      );

      if (settlementTiming === "during lookup")
        await settleRun(f.handlers, rebuild);
      expect(finalize).not.toHaveBeenCalled();
      lookup.resolve(match);
      const result = await pending;
      expect(result?.appendSystemContext).toContain("### Working set skills");
      expect(result?.prependContext).toBeUndefined();
      if (settlementTiming === "after lookup") {
        expect(f.turnAssociations.resolve(rebuild.runId)?.turnKey).toBe(
          turnKey,
        );
        await settleRun(f.handlers, rebuild);
      }

      expect(f.tracker.getCurrentState(ctx.sessionId)).toMatchObject({
        turnKey,
        timestamps: { end: expect.any(String) },
      });
      expect(f.turnAssociations.hasActiveSession(ctx.sessionId)).toBe(false);
      await settleRun(f.handlers, rebuild);
      expect(finalize).toHaveBeenCalledOnce();
      expect(f.selector).toHaveBeenCalledOnce();
      expect(warn).not.toHaveBeenCalledWith(
        expect.stringContaining("before_prompt_build hook error"),
      );
    },
  );

  it("joins pending preparation before a rebuild exits prompt routing", async () => {
    const f = fixture();
    const release = deferred<void>(undefined);
    const prepareTurn = f.tracker.preparePromptTurn.bind(f.tracker);
    const prepare = vi
      .spyOn(f.tracker, "preparePromptTurn")
      .mockImplementationOnce(async (params) => {
        await release.promise;
        return prepareTurn(params);
      });
    const first = f.handlers.onBeforePromptBuild(admitted, ctx);
    await until(() => prepare.mock.calls.length === 1);
    const rebuild = { ...noKey, runId: "rebuild" };
    const lookup = deferred<typeof match | undefined>(undefined);
    f.sessionLookup.mockReturnValueOnce(lookup.promise);
    let lookupReleased = false;
    let rebuiltAfterLookup = false;
    const pending = f.handlers.onBeforePromptBuild(admitted, {
      ...rebuild,
      inputProvenance: { kind: "internal_system" },
      hookInvocation: {
        assertActive: () => {
          if (lookupReleased) rebuiltAfterLookup = true;
        },
      },
    });
    await until(() => f.sessionLookup.mock.calls.length === 1);
    await settleRun(f.handlers, rebuild);
    lookupReleased = true;
    lookup.resolve(match);
    await until(() => rebuiltAfterLookup);

    release.resolve();
    await Promise.all([first, pending]);
    expect(prepare).toHaveBeenCalledOnce();
    expect(
      f.tracker.getCurrentState(ctx.sessionId)?.timestamps?.end,
    ).toBeTruthy();
    expect(f.turnAssociations.hasActiveSession(ctx.sessionId)).toBe(false);
  });

  it.each(["prepared", "preparing"] as const)(
    "settles a routing-excluded alias when the same admission is %s after working-set resolution",
    async (preparation) => {
      const f = fixture();
      const workingSet = deferred(["fixture"]);
      const afterWorkingSet = deferred<void>(undefined);
      const releasePreparation = deferred<void>(undefined);
      const prepareTurn = f.tracker.preparePromptTurn.bind(f.tracker);
      const prepare = vi
        .spyOn(f.tracker, "preparePromptTurn")
        .mockImplementationOnce(async (params) => {
          await releasePreparation.promise;
          return prepareTurn(params);
        });
      const finalize = vi.spyOn(f.tracker, "finalizeTurnFromAgentEnd");
      f.getWorkingSetSkills.mockReturnValueOnce(workingSet.promise);
      const rebuild = { ...ctx, runId: "rebuild" };
      let workingSetReleased = false;
      const first = f.handlers.onBeforePromptBuild(admitted, {
        ...rebuild,
        hookInvocation: {
          assertActive: () => {
            if (workingSetReleased) afterWorkingSet.resolve();
          },
        },
      });
      await until(() => f.getWorkingSetSkills.mock.calls.length === 1);
      expect(prepare).not.toHaveBeenCalled();

      const newerKey = "agent:main:direct:current";
      const second = f.handlers.onBeforePromptBuild(admitted, {
        ...ctx,
        sessionKey: newerKey,
      });
      await until(() => prepare.mock.calls.length === 1);
      if (preparation === "prepared") {
        releasePreparation.resolve();
        await second;
      }

      f.setConfig(
        resolveConfig({ routing: { scope: { chatTypes: ["group"] } } }),
      );
      await settleRun(
        f.handlers,
        { ...rebuild, sessionKey: newerKey },
        "settled reply",
      );
      expect(finalize).not.toHaveBeenCalled();
      workingSetReleased = true;
      workingSet.resolve(["fixture"]);
      await afterWorkingSet.promise;
      if (preparation === "preparing") releasePreparation.resolve();

      const [result] = await Promise.all([first, second]);
      expect(result?.appendSystemContext).toContain("### Working set skills");
      expect(result?.prependContext).toBeUndefined();
      expect(prepare).toHaveBeenCalledOnce();
      expect(finalize).toHaveBeenCalledOnce();
      expect(f.tracker.getCurrentState(ctx.sessionId)).toMatchObject({
        result: "settled reply",
        timestamps: { end: expect.any(String) },
      });
      expect(f.turnAssociations.hasActiveSession(ctx.sessionId)).toBe(false);
    },
  );

  it("clears Review activity for an untracked skipped run settled during lookup", async () => {
    const f = fixture();
    f.setConfig(
      resolveConfig({ routing: { scope: { chatTypes: ["group"] } } }),
    );
    const lookup = deferred<typeof match | undefined>(undefined);
    f.sessionLookup.mockReturnValueOnce(lookup.promise);
    const pending = f.handlers.onBeforePromptBuild(admitted, noKey);
    await until(() => f.sessionLookup.mock.calls.length === 1);
    await settleRun(f.handlers, {
      runId: ctx.runId,
      sessionKey: match.sessionKey,
    });
    expect(f.turnAssociations.hasActiveSession(ctx.sessionId)).toBe(true);
    lookup.resolve(match);
    await pending;

    expect(f.turnAssociations.hasActiveSession(ctx.sessionId)).toBe(false);
    expect(f.turnAssociations.hasRun(ctx.runId)).toBe(true);
    expect(f.tracker.getCurrentState(ctx.sessionId)?.turnKey).toBeUndefined();
    expect(f.selector).not.toHaveBeenCalled();
  });

  it("keeps a fresh run bindable after an unrelated key-only settlement during lookup", async () => {
    const f = fixture();
    const lookup = deferred<typeof match | undefined>(undefined);
    f.sessionLookup.mockReturnValueOnce(lookup.promise);
    const finalize = vi.spyOn(f.tracker, "finalizeTurnFromAgentEnd");
    const pending = f.handlers.onBeforePromptBuild(admitted, noKey);
    await until(() => f.sessionLookup.mock.calls.length === 1);
    await settleRun(f.handlers, {
      runId: ctx.runId,
      sessionKey: "agent:main:unrelated",
    });
    expect(f.turnAssociations.hasActiveSession(ctx.sessionId)).toBe(true);
    lookup.resolve(match);
    await pending;

    const current = f.tracker.getCurrentState(ctx.sessionId);
    expect(current?.timestamps?.end).toBeUndefined();
    expect(f.turnAssociations.resolve(ctx.runId)).toMatchObject({
      sessionKey: match.sessionKey,
      turnKey: current?.turnKey,
    });
    expect(finalize).not.toHaveBeenCalled();
    await settleRun(f.handlers, ctx);
    expect(finalize).toHaveBeenCalledOnce();
    expect(
      f.tracker.getCurrentState(ctx.sessionId)?.timestamps?.end,
    ).toBeTruthy();
  });

  it.each(["native", "legacy-named", "legacy-anonymous"])(
    "rejects an older %s lookup returning after the newer request",
    async (kind) => {
      const f = fixture();
      const lookup = deferred<typeof match | undefined>(match);
      f.sessionLookup.mockReturnValueOnce(lookup.promise);
      const firstEvent = kind === "native" ? admitted : event;
      const secondEvent = {
        ...event,
        prompt: "fixture next",
        messages: [{ role: "user", content: "fixture next" }],
        ...(kind === "native" ? { currentUserMessageId: "admission-b" } : {}),
      };
      const firstCtx =
        kind === "legacy-anonymous" ? { ...noKey, runId: undefined } : noKey;
      const first = f.handlers.onBeforePromptBuild(firstEvent, firstCtx);
      await until(() => f.sessionLookup.mock.calls.length === 1);
      const secondCtx = {
        ...ctx,
        runId: kind === "legacy-anonymous" ? undefined : "run-b",
      };
      const second = await f.handlers.onBeforePromptBuild(
        secondEvent,
        secondCtx,
      );
      const turnB = f.tracker.getCurrentState("session")?.turnKey;
      lookup.resolve(match);
      expect((await first)?.prependContext).toBeUndefined();
      expect(second?.prependContext).toContain("\n- fixture: Fixture skill.");
      expect(f.tracker.getCurrentState("session")?.turnKey).toBe(turnB);
      expect(f.selector).toHaveBeenCalledTimes(1);
      await f.handlers.onBeforePromptBuild(secondEvent, secondCtx);
      expect(f.selector).toHaveBeenCalledTimes(1);
    },
  );

  it("fences a pending old run from falling back to a newer anonymous turn", async () => {
    const f = fixture();
    const lookup = deferred<typeof match | undefined>(match);
    f.sessionLookup.mockReturnValueOnce(lookup.promise);
    const first = f.handlers.onBeforePromptBuild(admitted, noKey);
    await until(() => f.sessionLookup.mock.calls.length === 1);
    await f.handlers.onBeforePromptBuild(
      { ...event, currentUserMessageId: "admission-b" },
      { ...ctx, runId: undefined },
    );
    const finalize = vi.spyOn(f.tracker, "finalizeTurnFromAgentEnd");
    await f.handlers.onAgentEnd(
      {
        runId: ctx.runId,
        success: true,
        messages: [{ role: "assistant", content: "late" }],
      },
      ctx,
    );
    await settleRun(f.handlers, ctx);
    expect(finalize).not.toHaveBeenCalled();
    expect(
      f.tracker.getCurrentState("session")?.timestamps?.end,
    ).toBeUndefined();
    lookup.resolve(match);
    await first;
  });

  it("makes a colliding run ambiguous while the second admission lookup is still pending", async () => {
    const f = fixture();
    await f.handlers.onBeforePromptBuild(admitted, ctx);
    const lookup = deferred<typeof match | undefined>(match);
    f.sessionLookup.mockReturnValueOnce(lookup.promise);
    const second = f.handlers.onBeforePromptBuild(
      { ...event, currentUserMessageId: "admission-b" },
      noKey,
    );
    await until(() => f.sessionLookup.mock.calls.length === 1);
    const finalize = vi.spyOn(f.tracker, "finalizeTurnFromAgentEnd");
    await f.handlers.onAgentEnd(
      {
        runId: ctx.runId,
        success: true,
        messages: [{ role: "assistant", content: "ambiguous" }],
      },
      ctx,
    );
    await settleRun(f.handlers, ctx);
    expect(finalize).not.toHaveBeenCalled();
    lookup.resolve(match);
    expect((await second)?.prependContext).toContain(
      "\n- fixture: Fixture skill.",
    );
    expect(f.selector).toHaveBeenCalledTimes(2);
  });

  it("rejects an expired invocation immediately after its lookup settles", async () => {
    const f = fixture();
    const lookup = deferred<typeof match | undefined>(match);
    f.sessionLookup.mockReturnValue(lookup.promise);
    let active = true;
    const prepare = vi.spyOn(f.tracker, "preparePromptTurn");
    const pending = f.handlers.onBeforePromptBuild(admitted, {
      ...noKey,
      hookInvocation: {
        assertActive: () => {
          if (!active) throw new Error("expired");
        },
      },
    });
    await until(() => f.sessionLookup.mock.calls.length === 1);
    active = false;
    lookup.resolve(match);
    await pending;
    expect(f.getWorkingSetSkills).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(f.selector).not.toHaveBeenCalled();
  });

  it("drains an accepted lookup on disposal without reserving a turn afterward", async () => {
    const f = fixture();
    const lookup = deferred<typeof match | undefined>(match);
    f.sessionLookup.mockReturnValue(lookup.promise);
    const prepare = vi.spyOn(f.tracker, "preparePromptTurn");
    const pending = f.handlers.onBeforePromptBuild(admitted, noKey);
    await until(() => f.sessionLookup.mock.calls.length === 1);
    f.lifecycle.abort();
    let disposed = false;
    const disposal = f.handlers.disposePromptWork().then(() => {
      disposed = true;
    });
    await Promise.resolve();
    expect(disposed).toBe(false);
    lookup.resolve(match);
    await Promise.all([pending, disposal]);
    expect(f.getWorkingSetSkills).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(f.selector).not.toHaveBeenCalled();
  });
});
