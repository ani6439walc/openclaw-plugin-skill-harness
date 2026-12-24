import { addAbortListener } from "node:events";
import { Worker } from "node:worker_threads";
import type { CollectionConfig } from "@wei840222/qmd";

const WORKER_EXIT_GRACE_MS = 1_000;
const WORKER_SHUTDOWN_GRACE_MS = 15_000;
const WORKER_ENV_KEYS = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "TZ",
  "XDG_CACHE_HOME",
  "QMD_SQLITE_BUSY_TIMEOUT",
];

export interface VectorSeedSpec {
  sourceDbPaths: string[];
  embedding: {
    baseUrl: string;
    model: string;
    dimension?: number;
  };
}

interface IndexUpdate {
  dbPath: string;
  collections: CollectionConfig["collections"];
  vectorSeed?: VectorSeedSpec;
}

export type IndexWork =
  IndexUpdate | { dbPath: string; migrateVectorLayout: true };

// The caller holds the build lock and store lease until the worker exits.
export async function updateIndexInWorker(
  input: IndexWork,
  {
    signal,
    shutdownSignal,
  }: {
    signal?: AbortSignal;
    shutdownSignal?: AbortSignal;
  } = {},
): Promise<void> {
  const abortError = () =>
    new DOMException("QMD index update aborted", "AbortError");
  if (signal?.aborted || shutdownSignal?.aborted) throw abortError();

  const env: NodeJS.ProcessEnv = {};
  for (const key of WORKER_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  const ext = import.meta.url.endsWith(".ts") ? "ts" : "js";
  const worker = new Worker(
    new URL(`./index-update-worker.${ext}`, import.meta.url),
    {
      workerData: input,
      execArgv: [],
      env,
    },
  );
  await new Promise<void>((resolve, reject) => {
    let updated = false;
    let terminating = false;
    let cancelled = false;
    let exitTimer: NodeJS.Timeout | undefined;
    let shutdownTimer: NodeJS.Timeout | undefined;
    let failure: Error | undefined;
    const terminate = () => {
      clearTimeout(exitTimer);
      clearTimeout(shutdownTimer);
      if (terminating) return;
      terminating = true;
      void worker.terminate();
    };
    const onMessage = (value: unknown) => {
      if (value !== "updated" || updated || terminating) return;
      updated = true;
      exitTimer = setTimeout(terminate, WORKER_EXIT_GRACE_MS);
      exitTimer.unref();
    };
    const onError = (error: unknown) => {
      failure =
        error instanceof Error ? error : new Error("QMD index worker failed");
    };
    const abort = () => {
      cancelled = true;
      terminate();
    };
    const abortListener = signal && addAbortListener(signal, abort);
    const shutdownListener =
      shutdownSignal &&
      addAbortListener(shutdownSignal, () => {
        shutdownTimer = setTimeout(abort, WORKER_SHUTDOWN_GRACE_MS);
        shutdownTimer.unref();
      });
    worker.on("message", onMessage);
    worker.once("error", onError);
    worker.once("exit", (code) => {
      abortListener?.[Symbol.dispose]();
      shutdownListener?.[Symbol.dispose]();
      clearTimeout(exitTimer);
      clearTimeout(shutdownTimer);
      worker.off("message", onMessage);
      worker.off("error", onError);
      if (cancelled) reject(abortError());
      else if (failure) reject(failure);
      else if (terminating)
        reject(
          new Error("QMD index worker did not exit within the grace period"),
        );
      else if (code !== 0 || !updated)
        reject(
          new Error(
            `QMD index worker exited without a completed update (${code})`,
          ),
        );
      else resolve();
    });
  });
}
