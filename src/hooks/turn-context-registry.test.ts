import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getOrCreateTurnContextRegistry,
  hashTurnPrompt,
  TURN_CONTEXT_REGISTRY_SYMBOL,
  type TurnContextContributor,
} from "./turn-context-registry.js";

const make = (id: string, priority: number): TurnContextContributor => ({
  id,
  priority,
  prepareTurnContext: async () => undefined,
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("turn context registry v1", () => {
  it("adopts a peer's installed registry and orders registrations deterministically", () => {
    vi.stubGlobal(TURN_CONTEXT_REGISTRY_SYMBOL, undefined);
    const registry = getOrCreateTurnContextRegistry();
    expect(getOrCreateTurnContextRegistry()).toBe(registry);
    const stale = registry.register(make("z", 20));
    const current = registry.register(make("z", 20));
    registry.register(make("a", 20));
    registry.register(make("b", 10));
    stale();
    expect(registry.list().map((c) => c.id)).toEqual(["b", "a", "z"]);
    current();
    expect(registry.list().map((c) => c.id)).toEqual(["b", "a"]);
    const peer = { ...registry };
    vi.stubGlobal(TURN_CONTEXT_REGISTRY_SYMBOL, peer);
    expect(getOrCreateTurnContextRegistry()).toBe(peer);
  });

  it("restores the previous contributor when a temporary registration unregisters", () => {
    vi.stubGlobal(TURN_CONTEXT_REGISTRY_SYMBOL, undefined);
    const registry = getOrCreateTurnContextRegistry();
    const live = make("same-id", 10);
    const temporary = make("same-id", 20);
    const unregisterLive = registry.register(live);
    const unregisterTemporary = registry.register(temporary);

    expect(registry.list()).toEqual([temporary]);
    unregisterTemporary();
    expect(registry.list()).toEqual([live]);
    unregisterLive();
    expect(registry.list()).toEqual([]);
  });

  it("keeps a newer contributor when an older registration unregisters twice", () => {
    vi.stubGlobal(TURN_CONTEXT_REGISTRY_SYMBOL, undefined);
    const registry = getOrCreateTurnContextRegistry();
    const old = make("same-id", 10);
    const current = make("same-id", 20);
    const unregisterOld = registry.register(old);
    const unregisterCurrent = registry.register(current);

    unregisterOld();
    expect(registry.list()).toEqual([current]);
    unregisterOld();
    expect(registry.list()).toEqual([current]);
    unregisterCurrent();
    expect(registry.list()).toEqual([]);
    unregisterCurrent();
    expect(registry.list()).toEqual([]);
  });

  it("removes a middle registration without restoring it later", () => {
    vi.stubGlobal(TURN_CONTEXT_REGISTRY_SYMBOL, undefined);
    const registry = getOrCreateTurnContextRegistry();
    const first = make("same-id", 10);
    const middle = make("same-id", 20);
    const last = make("same-id", 30);
    const unregisterFirst = registry.register(first);
    const unregisterMiddle = registry.register(middle);
    const unregisterLast = registry.register(last);

    unregisterMiddle();
    expect(registry.list()).toEqual([last]);
    unregisterLast();
    expect(registry.list()).toEqual([first]);
    unregisterFirst();
    expect(registry.list()).toEqual([]);
  });

  it("fences run aliases, fallback hashes, lookup windows, clearing and FIFO capacity", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    vi.stubGlobal(TURN_CONTEXT_REGISTRY_SYMBOL, undefined);
    const registry = getOrCreateTurnContextRegistry();
    const promptHash = hashTurnPrompt("  abc\n");
    expect(promptHash).toBe("ba7816bf8f01cfea");
    const key = { contributorId: "skill-harness", sessionId: "s", promptHash };
    const mark = (assemblyId: string, runId?: string) =>
      registry.markAttempted({
        ...key,
        runId,
        record: {
          assemblyId,
          attemptedAtMs: Date.now(),
          promptHash,
          status: "skipped",
        },
      });
    mark("primary", "run");
    expect(registry.wasAttempted({ ...key, runId: "other" })).toBeUndefined();
    mark("locked");
    expect(
      registry.wasAttempted({ ...key, runId: "run", promptHash: "other" })
        ?.assemblyId,
    ).toBe("primary");
    expect(registry.wasAttempted({ ...key, runId: "other" })?.assemblyId).toBe(
      "locked",
    );
    expect(
      registry.wasAttempted({ ...key, sessionId: "other" }),
    ).toBeUndefined();
    expect(
      registry.wasAttempted({ ...key, promptHash: "other" }),
    ).toBeUndefined();
    expect(
      registry.wasAttempted({ ...key, contributorId: "other", runId: "run" }),
    ).toBeUndefined();
    vi.setSystemTime(60_000);
    expect(registry.wasAttempted(key)).toBeUndefined();
    vi.setSystemTime(299_999);
    expect(registry.wasAttempted({ ...key, runId: "run" })).toBeDefined();
    vi.setSystemTime(300_000);
    expect(registry.wasAttempted({ ...key, runId: "run" })).toBeUndefined();
    for (let i = 0; i <= 512; i++) mark(String(i), String(i));
    expect(registry.wasAttempted({ ...key, runId: "0" })).toBeUndefined();
    expect(registry.wasAttempted({ ...key, runId: "1" })).toBeDefined();
    registry.clearAttempts({ runId: "1" });
    expect(registry.wasAttempted({ ...key, runId: "1" })).toBeUndefined();
    registry.clearAttempts({ sessionId: "s" });
    expect(registry.wasAttempted({ ...key, runId: "512" })).toBeUndefined();
  });
});
