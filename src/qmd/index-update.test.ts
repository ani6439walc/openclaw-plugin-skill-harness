import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createStore } from "@wei840222/qmd";
import { expect, it } from "vitest";
import { updateIndexInWorker } from "./index-update.js";

it("refreshes a live reader and allows a second update after a worker failure", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "qmd-worker-"));
  try {
    const docs = path.join(root, "refs");
    await mkdir(docs);
    const dbPath = path.join(root, "test.sqlite");
    const collections = { refs: { path: docs, pattern: "**/*.md" } };
    const reader = await createStore({ dbPath, config: { collections } });
    try {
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
