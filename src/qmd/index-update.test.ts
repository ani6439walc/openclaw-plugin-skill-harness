import { EventEmitter, getEventListeners } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { createStore } from "@wei840222/qmd";
import { afterEach, expect, it, vi } from "vitest";
import { updateIndexInWorker } from "./index-update.js";

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  return { ...actual, Worker: vi.fn(class extends actual.Worker {}) };
});

const workerConstructor = vi.mocked(Worker);
const input = { dbPath: "unused.sqlite", collections: {} };

function mockWorker() {
  const worker = Object.assign(new EventEmitter(), {
    terminate: vi.fn().mockResolvedValue(1),
  });
  workerConstructor.mockImplementationOnce(function () {
    return worker as unknown as Worker;
  });
  return worker;
}

afterEach(() => {
  workerConstructor.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (vi.isFakeTimers()) {
    const timers = vi.getTimerCount();
    vi.useRealTimers();
    expect(timers).toBe(0);
  }
});

it.each(["signal", "shutdownSignal"] as const)(
  "rejects pre-aborted %s before spawning a worker",
  async (kind) => {
    const signal = AbortSignal.abort(new Error("caller cancelled"));
    await expect(
      updateIndexInWorker(input, { [kind]: signal }),
    ).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(workerConstructor).not.toHaveBeenCalled();
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  },
);

it.each([false, true])(
  "aborts an in-flight worker and waits for exit (updated=%s)",
  async (updated) => {
    vi.useFakeTimers();
    const worker = mockWorker();
    const controller = new AbortController();
    const { signal } = controller;
    const update = updateIndexInWorker(input, { signal });
    const settled = vi.fn();
    void update.then(settled, settled);
    expect(getEventListeners(signal, "abort")).toHaveLength(1);

    if (updated) worker.emit("message", "updated");
    controller.abort();
    await Promise.resolve();

    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(settled).not.toHaveBeenCalled();
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);

    worker.emit("exit", 1);
    await expect(update).rejects.toMatchObject({ name: "AbortError" });
    expect(worker.eventNames()).toEqual([]);
  },
);

it.each([false, true])(
  "gives a draining worker 15 seconds to finish (exceeds grace=%s)",
  async (exceedsGrace) => {
    vi.useFakeTimers();
    const setTimer = vi.spyOn(globalThis, "setTimeout");
    const worker = mockWorker();
    const controller = new AbortController();
    const update = updateIndexInWorker(input, {
      shutdownSignal: controller.signal,
    });
    const result = update.catch((error: unknown) => error);
    controller.abort();
    expect(setTimer.mock.results[0]?.value.hasRef()).toBe(false);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(worker.terminate).not.toHaveBeenCalled();
    if (exceedsGrace) {
      await vi.advanceTimersByTimeAsync(1);
      expect(worker.terminate).toHaveBeenCalledOnce();
      worker.emit("message", "updated");
      worker.emit("exit", 0);
      expect(await result).toMatchObject({ name: "AbortError" });
    } else {
      worker.emit("message", "updated");
      worker.emit("exit", 0);
      await expect(result).resolves.toBeUndefined();
    }
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    expect(worker.eventNames()).toEqual([]);
  },
);

it("terminates a worker that lingers after reporting an update", async () => {
  vi.useFakeTimers();
  const worker = mockWorker();
  const controller = new AbortController();
  const update = updateIndexInWorker(input, { signal: controller.signal });
  const settled = vi.fn();
  void update.then(settled, settled);
  worker.emit("message", "updated");
  expect(worker.terminate).not.toHaveBeenCalled();

  await vi.runOnlyPendingTimersAsync();
  expect(worker.terminate).toHaveBeenCalledOnce();
  expect(settled).not.toHaveBeenCalled();

  worker.emit("exit", 1);
  await expect(update).rejects.toThrow("did not exit within the grace period");
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  expect(worker.eventNames()).toEqual([]);
});

it.each([undefined, new Error("worker failed")])(
  "cleans up the grace timer and abort listener on exit (error=%s)",
  async (error) => {
    vi.useFakeTimers();
    const setTimer = vi.spyOn(globalThis, "setTimeout");
    const worker = mockWorker();
    const controller = new AbortController();
    const update = updateIndexInWorker(input, { signal: controller.signal });
    worker.emit("message", "updated");
    expect(vi.getTimerCount()).toBe(1);
    expect(setTimer.mock.results[0]?.value.hasRef()).toBe(false);
    if (error) worker.emit("error", error);
    worker.emit("exit", error ? 1 : 0);

    if (error) await expect(update).rejects.toBe(error);
    else await expect(update).resolves.toBeUndefined();
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    expect(worker.eventNames()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    controller.abort();
    expect(worker.terminate).not.toHaveBeenCalled();
  },
);

it.each([
  { state: "ready" },
  { state: "unavailable" },
  {
    state: "building",
    lexicalError: "QMD lexical index incomplete (building)",
  },
  { state: "dirty", lexicalError: "QMD lexical index incomplete (dirty)" },
  { state: "ready", closeError: new Error("secondary close failure") },
  {
    state: "ready",
    updateError: new Error("original update failure"),
    closeError: new Error("secondary close failure"),
  },
])(
  "checks completion, closes the store, and preserves the first failure (%j)",
  async ({ state, updateError, closeError, lexicalError }) => {
    const store = {
      update: updateError
        ? vi.fn().mockRejectedValue(updateError)
        : vi.fn().mockResolvedValue(undefined),
      close: closeError
        ? vi.fn().mockRejectedValue(closeError)
        : vi.fn().mockResolvedValue(undefined),
      getStatus: async () => ({
        diagnostics: {
          lexical: {
            state,
            channels: { char: "ready", word: "ready", bigram: "ready" },
          },
        },
      }),
    };
    const parentPort = { postMessage: vi.fn(), close: vi.fn() };
    vi.doMock("@wei840222/qmd", () => ({ createStore: async () => store }));
    vi.doMock("node:worker_threads", () => ({ parentPort, workerData: input }));
    vi.resetModules();
    try {
      const module = import("./index-update-worker.js");
      if (updateError || closeError)
        await expect(module).rejects.toBe(updateError ?? closeError);
      else if (lexicalError) await expect(module).rejects.toThrow(lexicalError);
      else await module;
      expect(store.close).toHaveBeenCalledOnce();
      if (updateError || closeError || lexicalError) {
        expect(parentPort.postMessage).not.toHaveBeenCalled();
      } else {
        expect(parentPort.postMessage).toHaveBeenCalledExactlyOnceWith(
          "updated",
        );
        expect(store.close).toHaveBeenCalledBefore(parentPort.postMessage);
        expect(parentPort.close).toHaveBeenCalledOnce();
        expect(parentPort.postMessage).toHaveBeenCalledBefore(parentPort.close);
      }
    } finally {
      vi.doUnmock("@wei840222/qmd");
      vi.doUnmock("node:worker_threads");
    }
  },
);

it("isolates worker credentials, refreshes a live reader, and retries after failure", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "qmd-worker-"));
  try {
    const docs = path.join(root, "refs");
    await mkdir(docs);
    const dbPath = path.join(root, "test.sqlite");
    const collections = { refs: { path: docs, pattern: "**/*.md" } };
    const reader = await createStore({ dbPath, config: { collections } });
    try {
      const secretKeys = [
        "BIFROST_VIRTUAL_KEY_OPENCLAW",
        "HINDSIGHT_API_KEY",
        "TYPESAFE_API_KEY",
      ];
      for (const key of secretKeys) vi.stubEnv(key, "test-placeholder");
      vi.stubEnv("TMPDIR", root);
      vi.stubEnv("QMD_SQLITE_BUSY_TIMEOUT", "250");
      const { Worker: RealWorker } = await vi.importActual<
        typeof import("node:worker_threads")
      >("node:worker_threads");
      workerConstructor.mockImplementationOnce(function (url, options) {
        const probe = `
          import assert from "node:assert/strict";
          import { tmpdir } from "node:os";
          for (const key of ${JSON.stringify(secretKeys)}) {
            assert.equal(Object.hasOwn(process.env, key), false);
          }
          assert.equal(tmpdir(), ${JSON.stringify(root)});
          assert.equal(process.env.QMD_SQLITE_BUSY_TIMEOUT, "250");
          await import(${JSON.stringify(String(url))});
        `;
        return new RealWorker(
          new URL(`data:text/javascript,${encodeURIComponent(probe)}`),
          options,
        );
      });
      const file = path.join(docs, "one.md");
      await writeFile(file, "# synchronousneedle\n");
      await updateIndexInWorker({ dbPath, collections });
      expect(await reader.searchLex("synchronousneedle")).toHaveLength(1);
      await expect(
        updateIndexInWorker({ dbPath: docs, collections }),
      ).rejects.toThrow();
      await writeFile(file, "# secondneedle\nMore words here.\n");
      await updateIndexInWorker({ dbPath, collections });
      expect(await reader.searchLex("secondneedle")).toHaveLength(1);
      expect(await reader.searchLex("synchronousneedle")).toHaveLength(0);
    } finally {
      await reader.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 20000);
