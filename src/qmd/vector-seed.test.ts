import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createStore, type QMDStore } from "@wei840222/qmd";
import { afterEach, describe, expect, it } from "vitest";
import {
  prepareEmbeddingTitleProvenance,
  recordEmbeddingTitleProvenance,
  seedVectorsFromSources,
} from "./vector-seed.js";

const roots: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      server.close((error) => (error ? reject(error) : resolve()));
      return promise;
    }),
  );
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function embedWithProvenance(
  store: QMDStore,
  options?: { force?: boolean },
) {
  const plan = prepareEmbeddingTitleProvenance(store, options);
  let threw = false;
  try {
    return await store.embed(options);
  } catch (error) {
    threw = true;
    throw error;
  } finally {
    recordEmbeddingTitleProvenance(store, plan, { threw });
  }
}

async function createMockEmbeddingServer(options?: { fail?: boolean }) {
  const embeddedInputs: string[] = [];
  let requestCount = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method !== "POST" || req.url !== "/v1/embeddings") {
        res.writeHead(404).end();
        return;
      }
      requestCount += 1;
      if (options?.fail) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "simulated outage" } }));
        return;
      }
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        input: string[];
        model: string;
        dimensions?: number;
      };
      const dim = parsed.dimensions ?? 32;
      embeddedInputs.push(...parsed.input);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          model: parsed.model,
          data: parsed.input.map((text, index) => ({
            object: "embedding",
            index,
            embedding: Array.from(
              { length: dim },
              (_, i) => ((text.length + i + 1) % 97) / 97,
            ),
          })),
          usage: { prompt_tokens: 10, total_tokens: 10 },
        }),
      );
    });
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("missing address");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    get requestCount() {
      return requestCount;
    },
    get embeddedInputs() {
      return embeddedInputs;
    },
    reset() {
      requestCount = 0;
      embeddedInputs.length = 0;
    },
  };
}

async function writeCollectionDocs(
  docsRoot: string,
  docs: Record<string, string>,
) {
  for (const [rel, content] of Object.entries(docs)) {
    const full = path.join(docsRoot, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  return {
    "skill-meta": {
      path: path.join(docsRoot, "meta"),
      pattern: "**/meta.md",
    },
    "skill-body": {
      path: path.join(docsRoot, "body"),
      pattern: "**/SKILL.md",
    },
  };
}

describe("seedVectorsFromSources", () => {
  it("reuses unchanged vectors with recorded provenance, preserves building status, and enforces strict document visibility isolation", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skill-harness-vec-seed-"));
    roots.push(root);
    const server = await createMockEmbeddingServer();

    const sourceDocs = await writeCollectionDocs(path.join(root, "src-docs"), {
      "meta/shared/meta.md": "# shared\nShared metadata text\n",
      "body/shared/SKILL.md": "Shared skill instructions for deployment.\n",
      "meta/secret-only-in-source/meta.md": "# secret\nPrivate source skill\n",
      "body/secret-only-in-source/SKILL.md":
        "Top secret workflow exclusive to source agent.\n",
    });
    const sourceDbPath = path.join(root, "source.sqlite");
    const sourceModels = {
      embed_api_url: server.baseUrl,
      embed_api_model: "text-embedding-3-small",
      embed_api_key: "source-key",
      embed_dimension: 32,
      generate_api_url: server.baseUrl,
      generate_api_model: "gpt-4o-mini",
      generate_api_key: "source-key",
    };
    const sourceStore = await createStore({
      dbPath: sourceDbPath,
      config: { collections: sourceDocs, models: sourceModels },
    });
    try {
      await sourceStore.update();
      const embedRes = await embedWithProvenance(sourceStore);
      expect(embedRes.errors).toBe(0);
    } finally {
      await sourceStore.close();
    }
    expect(server.embeddedInputs.length).toBeGreaterThanOrEqual(4);
    server.reset();

    // Target shares "shared", omits "secret-only-in-source", and adds "new-skill"
    const targetDocs = await writeCollectionDocs(path.join(root, "tgt-docs"), {
      "meta/shared/meta.md": "# shared\nShared metadata text\n",
      "body/shared/SKILL.md": "Shared skill instructions for deployment.\n",
      "meta/new-skill/meta.md": "# new-skill\nBrand new skill meta\n",
      "body/new-skill/SKILL.md": "Brand new skill body content.\n",
    });
    const targetDbPath = path.join(root, "target.sqlite");

    // Step 1: Worker opens target store WITHOUT credentials, runs update + seed
    const workerStore = await createStore({
      dbPath: targetDbPath,
      config: {
        collections: targetDocs,
        models: {
          embed_api_url: server.baseUrl,
          embed_api_model: "text-embedding-3-small",
          embed_dimension: 32,
        },
      },
    });
    try {
      await workerStore.update();
      const seeded = await seedVectorsFromSources(workerStore, [sourceDbPath]);
      expect(seeded.seededDocs).toBe(2);
      expect(seeded.seededChunks).toBe(2);

      // Must NOT promote embedding_index_state to ready before embed() finishes.
      const stateRow = workerStore.internal.db
        .prepare("SELECT status, lease_owner FROM embedding_index_state")
        .get() as { status: string; lease_owner: string | null } | undefined;
      expect(stateRow).toEqual({ status: "building", lease_owner: null });

      // Must NOT copy any vector rows for documents absent from target catalog.
      const secretHashes = workerStore.internal.db
        .prepare(
          `SELECT cv.hash FROM content_vectors cv
           LEFT JOIN documents d ON d.hash = cv.hash AND d.active = 1
           WHERE d.hash IS NULL`,
        )
        .all();
      expect(secretHashes).toHaveLength(0);
    } finally {
      await workerStore.close();
    }

    // Step 2: Owning instance opens target with credentials and calls embed()
    // Use a different API key so QMD's in-memory document cache cannot hide re-embedding!
    const targetStore = await createStore({
      dbPath: targetDbPath,
      config: {
        collections: targetDocs,
        models: { ...sourceModels, embed_api_key: "target-distinct-key" },
      },
    });
    try {
      const embedRes = await embedWithProvenance(targetStore);
      expect(embedRes.errors).toBe(0);
      expect(embedRes.docsProcessed).toBe(2);
      // Only the 2 new-skill docs should hit the remote embedding endpoint.
      expect(server.embeddedInputs).toHaveLength(2);
      expect(
        server.embeddedInputs.every(
          (text) => !text.includes("Shared skill instructions"),
        ),
      ).toBe(true);

      const status = await targetStore.getStatus();
      expect(status.needsEmbedding).toBe(0);
      expect(status.diagnostics?.embedding.build.state).toBe("ready");

      // Vector search finds shared & new-skill, never secret-only-in-source
      const hits = await targetStore.searchVector("Top secret workflow");
      expect(
        hits.every((hit) => !hit.filepath.includes("secret-only-in-source")),
      ).toBe(true);
    } finally {
      await targetStore.close();
    }
  });

  it("safely falls back when source databases are missing, corrupt, legacy without provenance, or incompatible", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skill-harness-vec-bad-"));
    roots.push(root);
    const server = await createMockEmbeddingServer();

    // Corrupt file
    const corruptPath = path.join(root, "corrupt.sqlite");
    await writeFile(corruptPath, "not a sqlite database at all", "utf8");

    // Legacy source embedded without skill_harness_vector_provenance
    const legacyDocs = await writeCollectionDocs(
      path.join(root, "legacy-docs"),
      {
        "meta/shared/meta.md": "# shared\nShared metadata\n",
      },
    );
    const legacyPath = path.join(root, "legacy.sqlite");
    const legacyStore = await createStore({
      dbPath: legacyPath,
      config: {
        collections: legacyDocs,
        models: {
          embed_api_url: server.baseUrl,
          embed_api_model: "text-embedding-3-small",
          embed_api_key: "k-legacy",
          embed_dimension: 32,
          generate_api_url: server.baseUrl,
          generate_api_model: "gpt-4o-mini",
          generate_api_key: "k-legacy",
        },
      },
    });
    try {
      await legacyStore.update();
      await legacyStore.embed();
    } finally {
      await legacyStore.close();
    }

    // Incompatible dimension source (dimension 16 vs target dimension 32)
    const incompatDocs = await writeCollectionDocs(
      path.join(root, "incompat-docs"),
      {
        "meta/shared/meta.md": "# shared\nShared metadata\n",
      },
    );
    const incompatPath = path.join(root, "incompat.sqlite");
    const incompatStore = await createStore({
      dbPath: incompatPath,
      config: {
        collections: incompatDocs,
        models: {
          embed_api_url: server.baseUrl,
          embed_api_model: "text-embedding-3-small",
          embed_api_key: "k1",
          embed_dimension: 16,
          generate_api_url: server.baseUrl,
          generate_api_model: "gpt-4o-mini",
          generate_api_key: "k1",
        },
      },
    });
    try {
      await incompatStore.update();
      await embedWithProvenance(incompatStore);
    } finally {
      await incompatStore.close();
    }
    server.reset();

    const targetDocs = await writeCollectionDocs(path.join(root, "tgt-docs"), {
      "meta/shared/meta.md": "# shared\nShared metadata\n",
    });
    const targetPath = path.join(root, "target.sqlite");
    const targetStore = await createStore({
      dbPath: targetPath,
      config: {
        collections: targetDocs,
        models: {
          embed_api_url: server.baseUrl,
          embed_api_model: "text-embedding-3-small",
          embed_api_key: "k2",
          embed_dimension: 32,
          generate_api_url: server.baseUrl,
          generate_api_model: "gpt-4o-mini",
          generate_api_key: "k2",
        },
      },
    });
    try {
      await targetStore.update();
      const seeded = await seedVectorsFromSources(targetStore, [
        path.join(root, "does-not-exist.sqlite"),
        corruptPath,
        legacyPath,
        incompatPath,
      ]);
      expect(seeded).toEqual({ seededDocs: 0, seededChunks: 0 });
      // Target DB must remain clean so normal full embed succeeds.
      const embedRes = await embedWithProvenance(targetStore);
      expect(embedRes.errors).toBe(0);
      expect(embedRes.docsProcessed).toBe(1);
    } finally {
      await targetStore.close();
    }
  });

  it("declines stale-title reuse after in-place edit of MIN(path) headingless duplicate", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "skill-harness-vec-title-edit-"),
    );
    roots.push(root);
    const server = await createMockEmbeddingServer();
    const sharedHeadinglessBody = "Checklist without any markdown heading.\n";

    const models = {
      embed_api_url: server.baseUrl,
      embed_api_model: "text-embedding-3-small",
      embed_api_key: "title-key-1",
      embed_dimension: 32,
      generate_api_url: server.baseUrl,
      generate_api_model: "gpt-4o-mini",
      generate_api_key: "title-key-1",
    };

    const writeRefCollections = async (
      docsRoot: string,
      refs: Record<string, string>,
    ) => {
      for (const [rel, content] of Object.entries(refs)) {
        const full = path.join(docsRoot, "references", rel);
        await mkdir(path.dirname(full), { recursive: true });
        await writeFile(full, content, "utf8");
      }
      return {
        "skill-references": {
          path: path.join(docsRoot, "references"),
          pattern: "**/*",
        },
      };
    };

    // Step 1: Donor indexes identical headingless alpha.md + beta.md.
    // QMD picks MIN(path) = s1/alpha.md -> embeds shared hash with title "alpha".
    const donorDocsRoot = path.join(root, "donor-docs");
    const donorDocs = await writeRefCollections(donorDocsRoot, {
      "s1/alpha.md": sharedHeadinglessBody,
      "s1/beta.md": sharedHeadinglessBody,
    });
    const donorPath = path.join(root, "donor.sqlite");
    const donor = await createStore({
      dbPath: donorPath,
      config: { collections: donorDocs, models },
    });
    try {
      await donor.update();
      expect((await embedWithProvenance(donor)).errors).toBe(0);
      expect(server.embeddedInputs).toHaveLength(1);
      expect(server.embeddedInputs[0]).toContain("alpha");

      // Step 2: Edit alpha.md IN PLACE so its row moves to a new hash while
      // beta.md remains the SOLE active row on the old hash (retaining QMD's
      // old "alpha"-prefixed vector via reusable-seq).
      await writeFile(
        path.join(donorDocsRoot, "references", "s1/alpha.md"),
        "Completely different edited alpha content.\n",
        "utf8",
      );
      await donor.update();
      expect((await embedWithProvenance(donor)).errors).toBe(0);

      // Verify beta.md is now the only document row for the old hash, yet
      // provenance still records "alpha".
      const betaRow = donor.internal.db
        .prepare("SELECT hash, title FROM documents WHERE path = 's1/beta.md'")
        .get() as { hash: string; title: string };
      expect(betaRow.title).toBe("beta");
      const allRowsForOldHash = donor.internal.db
        .prepare("SELECT path, title FROM documents WHERE hash = ?")
        .all(betaRow.hash) as Array<{ path: string; title: string }>;
      expect(allRowsForOldHash).toEqual([
        { path: "s1/beta.md", title: "beta" },
      ]);
      const provRow = donor.internal.db
        .prepare(
          "SELECT title FROM skill_harness_vector_provenance WHERE hash = ?",
        )
        .get(betaRow.hash) as { title: string };
      expect(provRow.title).toBe("alpha");
    } finally {
      await donor.close();
    }
    server.reset();

    // Step 3: Fresh target with beta.md (same old hash, target title = "beta")
    // MUST decline the stale "alpha"-prefixed donor vector and embed with "beta".
    const betaTargetDocs = await writeRefCollections(path.join(root, "tgt-b"), {
      "s1/beta.md": sharedHeadinglessBody,
    });
    const betaTargetPath = path.join(root, "target-beta.sqlite");
    const betaTarget = await createStore({
      dbPath: betaTargetPath,
      config: {
        collections: betaTargetDocs,
        models: { ...models, embed_api_key: "title-key-beta" },
      },
    });
    try {
      await betaTarget.update();
      const seeded = await seedVectorsFromSources(betaTarget, [donorPath]);
      expect(seeded).toEqual({ seededDocs: 0, seededChunks: 0 });
      const embedRes = await embedWithProvenance(betaTarget);
      expect(embedRes.errors).toBe(0);
      expect(embedRes.docsProcessed).toBe(1);
      expect(server.embeddedInputs).toHaveLength(1);
      expect(server.embeddedInputs[0]).toContain("beta");
    } finally {
      await betaTarget.close();
    }
    server.reset();

    // Step 4: Fresh target with alpha.md (same old hash, target title = "alpha")
    // CAN safely reuse the donor vector because provenance proves title === "alpha".
    const alphaTargetDocs = await writeRefCollections(
      path.join(root, "tgt-a"),
      {
        "s1/alpha.md": sharedHeadinglessBody,
      },
    );
    const alphaTargetPath = path.join(root, "target-alpha.sqlite");
    const alphaTarget = await createStore({
      dbPath: alphaTargetPath,
      config: {
        collections: alphaTargetDocs,
        models: { ...models, embed_api_key: "title-key-alpha" },
      },
    });
    try {
      await alphaTarget.update();
      const seeded = await seedVectorsFromSources(alphaTarget, [donorPath]);
      expect(seeded).toEqual({ seededDocs: 1, seededChunks: 1 });
      const embedRes = await embedWithProvenance(alphaTarget);
      expect(embedRes.errors).toBe(0);
      expect(server.embeddedInputs).toHaveLength(0);
    } finally {
      await alphaTarget.close();
    }
  });

  it("reads donor rows in a consistent read-only snapshot and closes cleanly without lingering transactions", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skill-harness-vec-snap-"));
    roots.push(root);
    const server = await createMockEmbeddingServer();
    const docs = await writeCollectionDocs(path.join(root, "docs"), {
      "meta/s1/meta.md": "# s1\nSnapshot consistency test\n",
      "body/s1/SKILL.md": "Body for snapshot consistency.\n",
    });
    const models = {
      embed_api_url: server.baseUrl,
      embed_api_model: "text-embedding-3-small",
      embed_api_key: "snap-key-1",
      embed_dimension: 32,
      generate_api_url: server.baseUrl,
      generate_api_model: "gpt-4o-mini",
      generate_api_key: "snap-key-1",
    };
    const donorPath = path.join(root, "donor.sqlite");
    const donor = await createStore({
      dbPath: donorPath,
      config: { collections: docs, models },
    });
    try {
      await donor.update();
      expect((await embedWithProvenance(donor)).errors).toBe(0);
    } finally {
      await donor.close();
    }
    server.reset();

    // Hold a concurrent WAL writer open on donor while seeding target.
    const concurrentWriter = await createStore({
      dbPath: donorPath,
      config: { collections: docs, models },
    });
    const targetPath = path.join(root, "target.sqlite");
    const target = await createStore({
      dbPath: targetPath,
      config: {
        collections: docs,
        models: { ...models, embed_api_key: "snap-key-2" },
      },
    });
    try {
      concurrentWriter.internal.db.exec("BEGIN IMMEDIATE");
      // Delete donor vector_rows inside uncommitted write transaction;
      // the reader's BEGIN DEFERRED snapshot must still see the committed rows.
      concurrentWriter.internal.db.exec("DELETE FROM vector_rows");
      await target.update();
      const seeded = await seedVectorsFromSources(target, [donorPath]);
      expect(seeded.seededDocs).toBe(2);
      expect(seeded.seededChunks).toBe(2);
      concurrentWriter.internal.db.exec("ROLLBACK");
    } finally {
      if (concurrentWriter.internal.db.inTransaction) {
        concurrentWriter.internal.db.exec("ROLLBACK");
      }
      await concurrentWriter.close();
      await target.close();
    }
  });

  it("refuses to seed into an already-ready target database", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skill-harness-vec-ready-"));
    roots.push(root);
    const server = await createMockEmbeddingServer();
    const models = {
      embed_api_url: server.baseUrl,
      embed_api_model: "text-embedding-3-small",
      embed_api_key: "ready-key-1",
      embed_dimension: 32,
      generate_api_url: server.baseUrl,
      generate_api_model: "gpt-4o-mini",
      generate_api_key: "ready-key-1",
    };

    const donorDocs = await writeCollectionDocs(path.join(root, "donor-docs"), {
      "meta/s1/meta.md": "# s1\nFirst skill\n",
      "meta/s2/meta.md": "# s2\nSecond skill\n",
    });
    const donorPath = path.join(root, "donor.sqlite");
    const donor = await createStore({
      dbPath: donorPath,
      config: { collections: donorDocs, models },
    });
    try {
      await donor.update();
      expect((await embedWithProvenance(donor)).errors).toBe(0);
    } finally {
      await donor.close();
    }

    // Target starts ready with s1, then gets s2 added via update() while status stays 'ready'.
    const targetDocsRoot = path.join(root, "target-docs");
    const targetDocs = await writeCollectionDocs(targetDocsRoot, {
      "meta/s1/meta.md": "# s1\nFirst skill\n",
    });
    const targetPath = path.join(root, "target.sqlite");
    const target = await createStore({
      dbPath: targetPath,
      config: {
        collections: targetDocs,
        models: { ...models, embed_api_key: "ready-key-2" },
      },
    });
    try {
      await target.update();
      expect((await embedWithProvenance(target)).errors).toBe(0);
      await writeCollectionDocs(targetDocsRoot, {
        "meta/s2/meta.md": "# s2\nSecond skill\n",
      });
      await target.update();
      const before = target.internal.db
        .prepare("SELECT status FROM embedding_index_state WHERE singleton = 1")
        .get() as { status: string };
      expect(before.status).toBe("ready");

      const seeded = await seedVectorsFromSources(target, [donorPath]);
      expect(seeded).toEqual({ seededDocs: 0, seededChunks: 0 });
      const status = await target.getStatus();
      expect(status.needsEmbedding).toBe(1);
    } finally {
      await target.close();
    }
  });

  it("invalidates provenance when a partially embedded hash changes MIN(path) title or a forced rebuild throws", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "skill-harness-vec-prov-inv-"),
    );
    roots.push(root);
    const server = await createMockEmbeddingServer();
    const models = {
      embed_api_url: server.baseUrl,
      embed_api_model: "text-embedding-3-small",
      embed_api_key: "prov-inv-key",
      embed_dimension: 32,
      generate_api_url: server.baseUrl,
      generate_api_model: "gpt-4o-mini",
      generate_api_key: "prov-inv-key",
    };

    const docsRoot = path.join(root, "docs");
    const body = "Shared headingless body for partial invalidation test.\n";
    await mkdir(path.join(docsRoot, "references", "s1"), { recursive: true });
    await writeFile(
      path.join(docsRoot, "references", "s1", "alpha.md"),
      body,
      "utf8",
    );
    await writeFile(
      path.join(docsRoot, "references", "s1", "beta.md"),
      body,
      "utf8",
    );
    const collections = {
      "skill-references": {
        path: path.join(docsRoot, "references"),
        pattern: "**/*",
      },
    };
    const dbPath = path.join(root, "donor.sqlite");
    const donor = await createStore({
      dbPath,
      config: { collections, models },
    });
    try {
      await donor.update();
      expect((await embedWithProvenance(donor)).errors).toBe(0);
      const docRow = donor.internal.db
        .prepare("SELECT hash FROM documents WHERE path = 's1/beta.md'")
        .get() as { hash: string };

      // Simulate a partially embedded 2-chunk hash (seq=0 present, total_chunks=2)
      // whose MIN(path) changes from alpha.md to beta.md before seq=1 is embedded.
      donor.internal.db
        .prepare(
          "UPDATE content_vectors SET total_chunks = 2 WHERE hash = ? AND seq = 0",
        )
        .run(docRow.hash);
      await writeFile(
        path.join(docsRoot, "references", "s1", "alpha.md"),
        "Edited alpha body moving alpha off the shared hash.\n",
        "utf8",
      );
      await donor.update();
      const partialPlan = prepareEmbeddingTitleProvenance(donor);
      expect(partialPlan.plannedNewTitles.has(docRow.hash)).toBe(false);
      const provAfterPartial = donor.internal.db
        .prepare(
          "SELECT title FROM skill_harness_vector_provenance WHERE hash = ?",
        )
        .get(docRow.hash);
      expect(provAfterPartial).toBeUndefined();

      // Verify force: true throw clears provenance fail-closed instead of recording stale titles.
      donor.internal.db
        .prepare(
          "UPDATE content_vectors SET total_chunks = 1 WHERE hash = ? AND seq = 0",
        )
        .run(docRow.hash);
      expect((await embedWithProvenance(donor, { force: true })).errors).toBe(
        0,
      );
      const provAfterForce = donor.internal.db
        .prepare("SELECT COUNT(*) AS cnt FROM skill_harness_vector_provenance")
        .get() as { cnt: number };
      expect(provAfterForce.cnt).toBeGreaterThan(0);

      const forcePlan = prepareEmbeddingTitleProvenance(donor, { force: true });
      // Provenance must already be purged BEFORE store.embed({ force: true })
      // runs so overlapping donor reads or aborted runs never see stale titles.
      const provMidForce = donor.internal.db
        .prepare("SELECT COUNT(*) AS cnt FROM skill_harness_vector_provenance")
        .get() as { cnt: number };
      expect(provMidForce.cnt).toBe(0);

      recordEmbeddingTitleProvenance(donor, forcePlan, { threw: true });
      const provAfterThrow = donor.internal.db
        .prepare("SELECT COUNT(*) AS cnt FROM skill_harness_vector_provenance")
        .get() as { cnt: number };
      expect(provAfterThrow.cnt).toBe(0);
    } finally {
      await donor.close();
    }
  });

  it("purges orphaned provenance before re-embedding a reappearing hash under a new filename", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "skill-harness-vec-orphan-reappear-"),
    );
    roots.push(root);
    const server = await createMockEmbeddingServer();
    const sharedBody = "Orphanable headingless checklist body.\n";
    const models = {
      embed_api_url: server.baseUrl,
      embed_api_model: "text-embedding-3-small",
      embed_api_key: "orphan-key-1",
      embed_dimension: 32,
      generate_api_url: server.baseUrl,
      generate_api_model: "gpt-4o-mini",
      generate_api_key: "orphan-key-1",
    };

    const docsRoot = path.join(root, "donor-docs");
    await mkdir(path.join(docsRoot, "references", "s1"), { recursive: true });
    const alphaPath = path.join(docsRoot, "references", "s1", "alpha.md");
    const betaPath = path.join(docsRoot, "references", "s1", "beta.md");
    await writeFile(alphaPath, sharedBody, "utf8");
    const collections = {
      "skill-references": {
        path: path.join(docsRoot, "references"),
        pattern: "**/*",
      },
    };
    const donorPath = path.join(root, "donor.sqlite");
    const donor = await createStore({
      dbPath: donorPath,
      config: { collections, models },
    });
    try {
      // Step 1: Embed alpha.md -> provenance records "alpha".
      await donor.update();
      expect((await embedWithProvenance(donor)).errors).toBe(0);
      const { hash } = donor.internal.db
        .prepare("SELECT hash FROM documents WHERE path = 's1/alpha.md'")
        .get() as { hash: string };
      expect(
        donor.internal.db
          .prepare(
            "SELECT title FROM skill_harness_vector_provenance WHERE hash = ?",
          )
          .get(hash),
      ).toEqual({ title: "alpha" });

      // Step 2: Remove alpha.md so its hash becomes orphaned and QMD cleans up
      // its content_vectors rows while leaving skill_harness_vector_provenance.
      await rm(alphaPath);
      await donor.update();
      donor.internal.cleanupOrphanedVectors();
      expect(
        donor.internal.db
          .prepare("SELECT COUNT(*) AS cnt FROM content_vectors WHERE hash = ?")
          .get(hash),
      ).toEqual({ cnt: 0 });

      // Step 3: Same body reappears under beta.md -> prepareEmbeddingTitleProvenance
      // must purge the orphaned "alpha" provenance BEFORE store.embed() writes
      // replacement vectors, and record "beta" afterward.
      await writeFile(betaPath, sharedBody, "utf8");
      await donor.update();
      const plan = prepareEmbeddingTitleProvenance(donor);
      expect(
        donor.internal.db
          .prepare(
            "SELECT title FROM skill_harness_vector_provenance WHERE hash = ?",
          )
          .get(hash),
      ).toBeUndefined();
      expect((await donor.embed()).errors).toBe(0);
      recordEmbeddingTitleProvenance(donor, plan);
      expect(
        donor.internal.db
          .prepare(
            "SELECT title FROM skill_harness_vector_provenance WHERE hash = ?",
          )
          .get(hash),
      ).toEqual({ title: "beta" });
    } finally {
      await donor.close();
    }
    server.reset();

    // Step 4: Downstream target with alpha.md MUST decline the "beta"-embedded
    // donor vector, while a downstream target with beta.md CAN safely reuse it.
    const alphaTgtRoot = path.join(root, "tgt-alpha");
    await mkdir(path.join(alphaTgtRoot, "references", "s1"), {
      recursive: true,
    });
    await writeFile(
      path.join(alphaTgtRoot, "references", "s1", "alpha.md"),
      sharedBody,
      "utf8",
    );
    const alphaTarget = await createStore({
      dbPath: path.join(root, "tgt-alpha.sqlite"),
      config: {
        collections: {
          "skill-references": {
            path: path.join(alphaTgtRoot, "references"),
            pattern: "**/*",
          },
        },
        models: { ...models, embed_api_key: "orphan-key-alpha" },
      },
    });
    try {
      await alphaTarget.update();
      expect(await seedVectorsFromSources(alphaTarget, [donorPath])).toEqual({
        seededDocs: 0,
        seededChunks: 0,
      });
    } finally {
      await alphaTarget.close();
    }

    const betaTgtRoot = path.join(root, "tgt-beta");
    await mkdir(path.join(betaTgtRoot, "references", "s1"), {
      recursive: true,
    });
    await writeFile(
      path.join(betaTgtRoot, "references", "s1", "beta.md"),
      sharedBody,
      "utf8",
    );
    const betaTarget = await createStore({
      dbPath: path.join(root, "tgt-beta.sqlite"),
      config: {
        collections: {
          "skill-references": {
            path: path.join(betaTgtRoot, "references"),
            pattern: "**/*",
          },
        },
        models: { ...models, embed_api_key: "orphan-key-beta" },
      },
    });
    try {
      await betaTarget.update();
      expect(await seedVectorsFromSources(betaTarget, [donorPath])).toEqual({
        seededDocs: 1,
        seededChunks: 1,
      });
    } finally {
      await betaTarget.close();
    }
  });

  it("blocks overlapping donor reads and aborted forced rebuilds from observing stale provenance", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "skill-harness-vec-force-overlap-"),
    );
    roots.push(root);
    const server = await createMockEmbeddingServer();
    const sharedBody = "Shared headingless force-rebuild overlap body.\n";
    const models = {
      embed_api_url: server.baseUrl,
      embed_api_model: "text-embedding-3-small",
      embed_api_key: "force-key-1",
      embed_dimension: 32,
      generate_api_url: server.baseUrl,
      generate_api_model: "gpt-4o-mini",
      generate_api_key: "force-key-1",
    };

    const donorDocsRoot = path.join(root, "donor-docs");
    await mkdir(path.join(donorDocsRoot, "references", "s1"), {
      recursive: true,
    });
    const alphaFile = path.join(donorDocsRoot, "references", "s1", "alpha.md");
    const betaFile = path.join(donorDocsRoot, "references", "s1", "beta.md");
    await writeFile(alphaFile, sharedBody, "utf8");
    await writeFile(betaFile, sharedBody, "utf8");
    const donorCollections = {
      "skill-references": {
        path: path.join(donorDocsRoot, "references"),
        pattern: "**/*",
      },
    };
    const donorPath = path.join(root, "donor.sqlite");
    const donor = await createStore({
      dbPath: donorPath,
      config: { collections: donorCollections, models },
    });
    try {
      // Initial build embeds under "alpha", then alpha.md is edited so beta.md
      // holds the hash while provenance still says "alpha".
      await donor.update();
      expect((await embedWithProvenance(donor)).errors).toBe(0);
      await writeFile(alphaFile, "Distinct alpha content.\n", "utf8");
      await donor.update();
      expect((await embedWithProvenance(donor)).errors).toBe(0);

      // Start a same-fingerprint forced rebuild: prepareEmbeddingTitleProvenance
      // must purge old "alpha" provenance BEFORE store.embed({ force: true })
      // runs, so even if an overlapping donor read occurs after replacement
      // chunks commit (or if shutdown/abort skips recordEmbeddingTitleProvenance),
      // an alpha.md target CANNOT copy the new beta-embedded vector.
      prepareEmbeddingTitleProvenance(donor, { force: true });
      expect((await donor.embed({ force: true })).errors).toBe(0);
      // Intentionally omit recordEmbeddingTitleProvenance to simulate
      // mid-flight overlapping read OR abort/admission-stop skipping recorder.

      const alphaTgtRoot = path.join(root, "tgt-alpha");
      await mkdir(path.join(alphaTgtRoot, "references", "s1"), {
        recursive: true,
      });
      await writeFile(
        path.join(alphaTgtRoot, "references", "s1", "alpha.md"),
        sharedBody,
        "utf8",
      );
      const alphaTarget = await createStore({
        dbPath: path.join(root, "tgt-alpha.sqlite"),
        config: {
          collections: {
            "skill-references": {
              path: path.join(alphaTgtRoot, "references"),
              pattern: "**/*",
            },
          },
          models: { ...models, embed_api_key: "force-key-target" },
        },
      });
      try {
        await alphaTarget.update();
        expect(await seedVectorsFromSources(alphaTarget, [donorPath])).toEqual({
          seededDocs: 0,
          seededChunks: 0,
        });
      } finally {
        await alphaTarget.close();
      }
    } finally {
      await donor.close();
    }
  });

  it("does not relabel retained endpoint-A vectors after interrupted A->B->A endpoint rollback", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "skill-harness-vec-endpoint-rollback-"),
    );
    roots.push(root);
    const serverA = await createMockEmbeddingServer();
    const serverB = await createMockEmbeddingServer({ fail: true });
    const sharedBody =
      "Headingless body surviving A->B->A endpoint rollback.\n";
    const freshBody = "Fresh headingless body added on rollback to A.\n";

    const modelsA = {
      embed_api_url: serverA.baseUrl,
      embed_api_model: "text-embedding-3-small",
      embed_api_key: "rollback-key-a",
      embed_dimension: 32,
      generate_api_url: serverA.baseUrl,
      generate_api_model: "gpt-4o-mini",
      generate_api_key: "rollback-key-a",
    };
    const modelsB = {
      ...modelsA,
      embed_api_url: serverB.baseUrl,
      embed_api_key: "rollback-key-b",
    };

    const donorDocsRoot = path.join(root, "donor-docs");
    await mkdir(path.join(donorDocsRoot, "references", "s1"), {
      recursive: true,
    });
    const alphaFile = path.join(donorDocsRoot, "references", "s1", "alpha.md");
    const betaFile = path.join(donorDocsRoot, "references", "s1", "beta.md");
    const gammaFile = path.join(donorDocsRoot, "references", "s1", "gamma.md");
    await writeFile(alphaFile, sharedBody, "utf8");
    const donorCollections = {
      "skill-references": {
        path: path.join(donorDocsRoot, "references"),
        pattern: "**/*",
      },
    };
    const donorPath = path.join(root, "donor.sqlite");

    // Step 1: Embed alpha.md under endpoint A -> records provenance (hash, A) -> "alpha".
    let sharedHash: string;
    let fingerprintA: string;
    const donorA = await createStore({
      dbPath: donorPath,
      config: { collections: donorCollections, models: modelsA },
    });
    try {
      await donorA.update();
      expect((await embedWithProvenance(donorA)).errors).toBe(0);
      expect(serverA.embeddedInputs).toHaveLength(1);
      expect(serverA.embeddedInputs[0]).toContain("alpha");
      const docRow = donorA.internal.db
        .prepare("SELECT hash FROM documents WHERE path = 's1/alpha.md'")
        .get() as { hash: string };
      sharedHash = docRow.hash;
      const stateA = donorA.internal.db
        .prepare(
          "SELECT fingerprint FROM embedding_index_state WHERE singleton = 1",
        )
        .get() as { fingerprint: string };
      fingerprintA = stateA.fingerprint;
      expect(
        donorA.internal.db
          .prepare(
            "SELECT title FROM skill_harness_vector_provenance WHERE hash = ? AND embed_fingerprint = ?",
          )
          .get(sharedHash, fingerprintA),
      ).toEqual({ title: "alpha" });
    } finally {
      await donorA.close();
    }
    serverA.reset();

    // Step 2: Rotate endpoint A -> B and abort mid-flight right after QMD's
    // beginEmbeddingBuild flips embedding_index_state to endpoint B (before
    // repairVectorOnlyEmbeddingRows runs), leaving complete A vector rows intact.
    const donorB = await createStore({
      dbPath: donorPath,
      config: { collections: donorCollections, models: modelsB },
    });
    try {
      donorB.internal.ensureVecTable = () => {
        throw new Error("simulated mid-flight abort after beginEmbeddingBuild");
      };
      await expect(embedWithProvenance(donorB)).rejects.toThrow(
        "simulated mid-flight abort after beginEmbeddingBuild",
      );
      // Simulate the crashed B run's build lease expiring before rollback.
      donorB.internal.db
        .prepare(
          "UPDATE embedding_index_state SET lease_expires_at = 0 WHERE singleton = 1",
        )
        .run();
      const stateB = donorB.internal.db
        .prepare(
          "SELECT fingerprint, status FROM embedding_index_state WHERE singleton = 1",
        )
        .get() as { fingerprint: string; status: string };
      expect(stateB.fingerprint).not.toBe(fingerprintA);
      expect(stateB.status).toBe("building");
      // Complete endpoint-A content_vectors and vector_rows must still be intact.
      expect(
        donorB.internal.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM content_vectors WHERE hash = ? AND embed_fingerprint = ?",
          )
          .get(sharedHash, fingerprintA),
      ).toEqual({ cnt: 1 });
      expect(
        donorB.internal.db
          .prepare("SELECT COUNT(*) AS cnt FROM vector_rows WHERE hash = ?")
          .get(sharedHash),
      ).toEqual({ cnt: 1 });
    } finally {
      await donorB.close();
    }

    // Step 3: Roll back to endpoint A with the same body now under beta.md
    // (plus a genuinely new gamma.md to confirm new embeds still record provenance).
    await rm(alphaFile);
    await writeFile(betaFile, sharedBody, "utf8");
    await writeFile(gammaFile, freshBody, "utf8");

    let gammaHash: string;
    const donorRollbackA = await createStore({
      dbPath: donorPath,
      config: { collections: donorCollections, models: modelsA },
    });
    try {
      await donorRollbackA.update();
      const gammaRow = donorRollbackA.internal.db
        .prepare("SELECT hash FROM documents WHERE path = 's1/gamma.md'")
        .get() as { hash: string };
      gammaHash = gammaRow.hash;

      // Non-force mismatch resume: state is B while active provider is A.
      // QMD flips state back to A and skips the retained complete A chunk for sharedHash,
      // embedding only gamma.md.
      const embedResRollback = await embedWithProvenance(donorRollbackA);
      expect(embedResRollback.errors).toBe(0);
      expect(serverA.embeddedInputs).toHaveLength(1);
      expect(serverA.embeddedInputs[0]).toContain("gamma");

      // Retained chunk MUST NOT be relabeled as "beta".
      expect(
        donorRollbackA.internal.db
          .prepare(
            "SELECT title FROM skill_harness_vector_provenance WHERE hash = ? AND embed_fingerprint = ?",
          )
          .get(sharedHash, fingerprintA),
      ).toBeUndefined();

      // Newly embedded gamma.md SHOULD record provenance "gamma".
      expect(
        donorRollbackA.internal.db
          .prepare(
            "SELECT title FROM skill_harness_vector_provenance WHERE hash = ? AND embed_fingerprint = ?",
          )
          .get(gammaHash, fingerprintA),
      ).toEqual({ title: "gamma" });
    } finally {
      await donorRollbackA.close();
    }
    serverA.reset();

    // Step 4: Downstream target with beta.md MUST decline the unproven retained vector,
    // while a downstream target with gamma.md CAN safely reuse its newly embedded vector.
    const betaTgtRoot = path.join(root, "tgt-beta");
    await mkdir(path.join(betaTgtRoot, "references", "s1"), {
      recursive: true,
    });
    await writeFile(
      path.join(betaTgtRoot, "references", "s1", "beta.md"),
      sharedBody,
      "utf8",
    );
    const betaTarget = await createStore({
      dbPath: path.join(root, "tgt-beta.sqlite"),
      config: {
        collections: {
          "skill-references": {
            path: path.join(betaTgtRoot, "references"),
            pattern: "**/*",
          },
        },
        models: { ...modelsA, embed_api_key: "rollback-key-tgt-beta" },
      },
    });
    try {
      await betaTarget.update();
      expect(await seedVectorsFromSources(betaTarget, [donorPath])).toEqual({
        seededDocs: 0,
        seededChunks: 0,
      });
    } finally {
      await betaTarget.close();
    }

    const gammaTgtRoot = path.join(root, "tgt-gamma");
    await mkdir(path.join(gammaTgtRoot, "references", "s1"), {
      recursive: true,
    });
    await writeFile(
      path.join(gammaTgtRoot, "references", "s1", "gamma.md"),
      freshBody,
      "utf8",
    );
    const gammaTarget = await createStore({
      dbPath: path.join(root, "tgt-gamma.sqlite"),
      config: {
        collections: {
          "skill-references": {
            path: path.join(gammaTgtRoot, "references"),
            pattern: "**/*",
          },
        },
        models: { ...modelsA, embed_api_key: "rollback-key-tgt-gamma" },
      },
    });
    try {
      await gammaTarget.update();
      expect(await seedVectorsFromSources(gammaTarget, [donorPath])).toEqual({
        seededDocs: 1,
        seededChunks: 1,
      });
    } finally {
      await gammaTarget.close();
    }
  });

  it("purges stale provenance and requires complete vector_rows before recording on metadata-only resume", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "skill-harness-vec-meta-only-"),
    );
    roots.push(root);
    let failServer = false;
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        if (req.method !== "POST" || req.url !== "/v1/embeddings") {
          res.writeHead(404).end();
          return;
        }
        if (failServer) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "simulated failure" } }));
          return;
        }
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          input: string[];
          model: string;
          dimensions?: number;
        };
        const dim = parsed.dimensions ?? 32;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            model: parsed.model,
            data: parsed.input.map((text, index) => ({
              object: "embedding",
              index,
              embedding: Array.from(
                { length: dim },
                (_, i) => ((text.length + i + 1) % 97) / 97,
              ),
            })),
            usage: { prompt_tokens: 10, total_tokens: 10 },
          }),
        );
      });
    });
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("missing address");
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    const models = {
      embed_api_url: baseUrl,
      embed_api_model: "text-embedding-3-small",
      embed_api_key: "meta-only-key",
      embed_dimension: 32,
      generate_api_url: baseUrl,
      generate_api_model: "gpt-4o-mini",
      generate_api_key: "meta-only-key",
    };

    const sharedBody = "Metadata-only vector_rows recovery headingless body.\n";
    const docsRoot = path.join(root, "donor-docs");
    await mkdir(path.join(docsRoot, "references", "s1"), { recursive: true });
    const alphaFile = path.join(docsRoot, "references", "s1", "alpha.md");
    const betaFile = path.join(docsRoot, "references", "s1", "beta.md");
    await writeFile(alphaFile, sharedBody, "utf8");
    await writeFile(betaFile, sharedBody, "utf8");
    const collections = {
      "skill-references": {
        path: path.join(docsRoot, "references"),
        pattern: "**/*",
      },
    };
    const donorPath = path.join(root, "donor.sqlite");
    const donor = await createStore({
      dbPath: donorPath,
      config: { collections, models },
    });
    try {
      // Embed alpha+beta -> provenance records "alpha".
      await donor.update();
      expect((await embedWithProvenance(donor)).errors).toBe(0);
      const { hash } = donor.internal.db
        .prepare("SELECT hash FROM documents WHERE path = 's1/beta.md'")
        .get() as { hash: string };

      // Edit alpha away so beta is MIN(path), and remove partition vector rows
      // while leaving metadata-only content_vectors intact.
      await writeFile(alphaFile, "Distinct edited alpha body.\n", "utf8");
      await donor.update();
      donor.internal.db
        .prepare(
          "DELETE FROM vectors_by_collection WHERE rowid IN (SELECT id FROM vector_rows WHERE hash = ?)",
        )
        .run(hash);
      donor.internal.db
        .prepare("DELETE FROM vector_rows WHERE hash = ?")
        .run(hash);

      // Step 1: Failing embed must purge stale "alpha" provenance pre-embed and
      // NOT record "beta" from metadata-only content_vectors post-attempt.
      failServer = true;
      const failPlan = prepareEmbeddingTitleProvenance(donor);
      expect(
        donor.internal.db
          .prepare(
            "SELECT title FROM skill_harness_vector_provenance WHERE hash = ?",
          )
          .get(hash),
      ).toBeUndefined();
      expect((await donor.embed()).errors).toBeGreaterThan(0);
      recordEmbeddingTitleProvenance(donor, failPlan);
      expect(
        donor.internal.db
          .prepare(
            "SELECT title FROM skill_harness_vector_provenance WHERE hash = ?",
          )
          .get(hash),
      ).toBeUndefined();

      // Step 2: Subsequent succeeding embed genuinely re-embeds under "beta"
      // with complete vector_rows and records provenance "beta".
      failServer = false;
      expect((await embedWithProvenance(donor)).errors).toBe(0);
      expect(
        donor.internal.db
          .prepare(
            "SELECT title FROM skill_harness_vector_provenance WHERE hash = ?",
          )
          .get(hash),
      ).toEqual({ title: "beta" });
    } finally {
      await donor.close();
    }

    // Downstream alpha.md must decline; downstream beta.md can reuse.
    const alphaTgtRoot = path.join(root, "tgt-alpha");
    await mkdir(path.join(alphaTgtRoot, "references", "s1"), {
      recursive: true,
    });
    await writeFile(
      path.join(alphaTgtRoot, "references", "s1", "alpha.md"),
      sharedBody,
      "utf8",
    );
    const alphaTarget = await createStore({
      dbPath: path.join(root, "tgt-alpha.sqlite"),
      config: {
        collections: {
          "skill-references": {
            path: path.join(alphaTgtRoot, "references"),
            pattern: "**/*",
          },
        },
        models: { ...models, embed_api_key: "meta-only-tgt-alpha" },
      },
    });
    try {
      await alphaTarget.update();
      expect(await seedVectorsFromSources(alphaTarget, [donorPath])).toEqual({
        seededDocs: 0,
        seededChunks: 0,
      });
    } finally {
      await alphaTarget.close();
    }

    const betaTgtRoot = path.join(root, "tgt-beta");
    await mkdir(path.join(betaTgtRoot, "references", "s1"), {
      recursive: true,
    });
    await writeFile(
      path.join(betaTgtRoot, "references", "s1", "beta.md"),
      sharedBody,
      "utf8",
    );
    const betaTarget = await createStore({
      dbPath: path.join(root, "tgt-beta.sqlite"),
      config: {
        collections: {
          "skill-references": {
            path: path.join(betaTgtRoot, "references"),
            pattern: "**/*",
          },
        },
        models: { ...models, embed_api_key: "meta-only-tgt-beta" },
      },
    });
    try {
      await betaTarget.update();
      expect(await seedVectorsFromSources(betaTarget, [donorPath])).toEqual({
        seededDocs: 1,
        seededChunks: 1,
      });
    } finally {
      await betaTarget.close();
    }
  });
});
