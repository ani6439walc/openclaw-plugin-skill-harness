import { parentPort, workerData } from "node:worker_threads";
import { createStore } from "@wei840222/qmd";
import type { IndexWork } from "./index-update.js";

// The caller passes an allowlisted runtime environment and no model credentials.
const work = workerData as IndexWork;
const seedEmbedding =
  "vectorSeed" in work ? work.vectorSeed?.embedding : undefined;
const store = await createStore({
  dbPath: work.dbPath,
  ...("collections" in work
    ? {
        config: {
          collections: work.collections,
          ...(seedEmbedding
            ? {
                models: {
                  embed_api_url: seedEmbedding.baseUrl,
                  embed_api_model: seedEmbedding.model,
                  ...(seedEmbedding.dimension !== undefined
                    ? { embed_dimension: seedEmbedding.dimension }
                    : {}),
                },
              }
            : {}),
        },
      }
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
    if (work.vectorSeed && work.vectorSeed.sourceDbPaths.length > 0) {
      try {
        const ext = import.meta.url.endsWith(".ts") ? "ts" : "js";
        const { seedVectorsFromSources }: typeof import("./vector-seed.js") =
          await import(new URL(`./vector-seed.${ext}`, import.meta.url).href);
        await seedVectorsFromSources(store, work.vectorSeed.sourceDbPaths);
      } catch {
        // Best-effort reuse: fall back to full embedding in the owning instance.
      }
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
