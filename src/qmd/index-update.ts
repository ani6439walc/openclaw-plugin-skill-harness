import { Worker } from "node:worker_threads";
import type { CollectionConfig } from "@wei840222/qmd";

export interface IndexUpdate {
  dbPath: string;
  collections: CollectionConfig["collections"];
}

// The caller holds the build lock and store lease until the worker exits.
export async function updateIndexInWorker(input: IndexUpdate): Promise<void> {
  const ext = import.meta.url.endsWith(".ts") ? "ts" : "js";
  const worker = new Worker(
    new URL(`./index-update-worker.${ext}`, import.meta.url),
    {
      workerData: input,
      execArgv: [],
    },
  );
  await new Promise<void>((resolve, reject) => {
    let done = false;
    let failure: Error | undefined;
    worker.on("message", (value: unknown) => {
      done = value === "updated";
    });
    worker.once("error", (error) => {
      failure =
        error instanceof Error ? error : new Error("QMD index worker failed");
    });
    worker.once("exit", (code) => {
      if (failure) reject(failure);
      else if (code !== 0 || !done)
        reject(
          new Error(
            `QMD index worker exited without a completed update (${code})`,
          ),
        );
      else resolve();
    });
  });
}
