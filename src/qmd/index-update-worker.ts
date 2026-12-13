import { parentPort, workerData } from "node:worker_threads";
import { createStore } from "@wei840222/qmd";
import type { IndexUpdate } from "./index-update.js";

// Only lexical indexing runs here. Do not transfer model credentials to the worker.
const { dbPath, collections } = workerData as IndexUpdate;
const store = await createStore({ dbPath, config: { collections } });
try {
  await store.update();
} finally {
  await store.close();
}
parentPort?.postMessage("updated");
