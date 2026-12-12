import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveConfig } from "../config.js";
import {
  MAX_PROMPT_HOOK_TIMEOUT_MS,
  promptRoutingBudgetMs,
  withPromptDeadline,
} from "./prompt-budget.js";

function deferred<T>(_cleanupValue: T) {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

afterEach(() => {
  if (vi.isFakeTimers()) expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

describe("prompt budget and deadline", () => {
  it("uses enabled search budgets plus selection and overhead", () => {
    const config = resolveConfig({});
    expect(promptRoutingBudgetMs(config.routing)).toBe(21_500);
    config.routing.skills.search.limit = 0;
    config.routing.skills.search.timeoutMs = 60_000;
    expect(promptRoutingBudgetMs(config.routing)).toBe(6_500);
    config.routing.skills.search.limit = 1;
    config.routing.timeoutMs = 60_000;
    expect(promptRoutingBudgetMs(config.routing)).toBe(121_500);
    expect(MAX_PROMPT_HOOK_TIMEOUT_MS).toBe(151_500);
    config.routing.decision = {
      ...config.routing.decision,
      enabled: true,
      timeoutMs: 30_000,
    };
    expect(promptRoutingBudgetMs(config.routing)).toBe(
      MAX_PROMPT_HOOK_TIMEOUT_MS,
    );
    expect(promptRoutingBudgetMs(config.routing, "pipeline")).toBe(121_500);
    config.routing.skills.search.limit = 0;
    expect(promptRoutingBudgetMs(config.routing)).toBe(61_500);
    const defaultEnabled = resolveConfig({
      routing: { decision: { enabled: true } },
    });
    expect(promptRoutingBudgetMs(defaultEnabled.routing)).toBe(23_000);
  });

  it("propagates parent cancellation and removes its deadline timer", async () => {
    vi.useFakeTimers();
    const parent = new AbortController();
    const done = deferred<void>(undefined);
    let signal: AbortSignal | undefined;
    const pending = withPromptDeadline(
      100,
      () => {},
      async (_assertActive, childSignal) => {
        signal = childSignal;
        await done.promise;
      },
      parent.signal,
    );
    const check = expect(pending).rejects.toThrow("cancelled");
    parent.abort();
    expect(signal?.aborted).toBe(true);
    await check;
    expect(vi.getTimerCount()).toBe(0);
    done.resolve();
  });

  it("expires guards even when an operation completes after its deadline", async () => {
    vi.useFakeTimers();
    const done = deferred<void>(undefined);
    let guard!: () => void;
    const pending = withPromptDeadline(
      100,
      () => {},
      async (assertActive) => {
        guard = assertActive;
        await done.promise;
      },
    );
    const check = expect(pending).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(100);
    await check;
    expect(guard).toThrow("expired");
    done.resolve();
  });
});
