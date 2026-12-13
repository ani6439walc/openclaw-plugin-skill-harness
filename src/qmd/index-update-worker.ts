import { parentPort, workerData } from "node:worker_threads";
import { createStore } from "@wei840222/qmd";
import type { IndexWork } from "./index-update.js";

// The caller passes an allowlisted runtime environment and no model credentials.
const work = workerData as IndexWork;
const store = await createStore({
  dbPath: work.dbPath,
  ...("collections" in work
    ? { config: { collections: work.collections } }
    : {}),
});
try {
  if ("migrateVectorLayout" in work) {
    const ext = import.meta.url.endsWith(".ts") ? "ts" : "js";
    const { needsVectorLayoutMigration }: typeof import("./vector-layout.js") =
      await import(new URL(`./vector-layout.${ext}`, import.meta.url).href);
    if (needsVectorLayoutMigration(store.internal.db)) {
      throw new Error("QMD vector layout migration incomplete");
    }
  } else {
    await store.update();
    const lexical = (await store.getStatus()).diagnostics?.lexical;
    // QMD's update() can return while a CJK rebuild is owned by another writer.
    if (
      !lexical ||
      !["ready", "unavailable"].includes(lexical.state) ||
      lexical.channels.char !== "ready" ||
      (lexical.state === "ready" &&
        (lexical.channels.word !== "ready" ||
          lexical.channels.bigram !== "ready"))
    ) {
      throw new Error(
        `QMD lexical index incomplete (${lexical?.state ?? "unknown"})`,
      );
    }
  }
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
