import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getOrCreateTurnContextRegistry,
  hashTurnPrompt,
  TURN_CONTEXT_REGISTRY_SYMBOL,
} from "./turn-context-registry.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("turn context registry v1", () => {
  it("adopts a peer's installed registry and orders registrations deterministically", () => {
    vi.stubGlobal(TURN_CONTEXT_REGISTRY_SYMBOL, undefined);
    const registry = getOrCreateTurnContextRegistry();
    expect(getOrCreateTurnContextRegistry()).toBe(registry);
    const make = (id: string, priority: number) => ({
      id,
      priority,
      prepareTurnContext: async () => undefined,
    });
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
