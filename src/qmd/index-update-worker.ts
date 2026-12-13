import { parentPort, workerData } from "node:worker_threads";
import { createStore } from "@wei840222/qmd";
import type { IndexUpdate } from "./index-update.js";

// The caller passes an allowlisted runtime environment and no model credentials.
const { dbPath, collections } = workerData as IndexUpdate;
const store = await createStore({ dbPath, config: { collections } });
try {
  await store.update();
} catch (error) {
  try {
    await store.close();
  } catch {
    // Keep the update failure when closing also fails.
  }
  throw error;
}
await store.close();
parentPort?.postMessage("updated");
parentPort?.close();
