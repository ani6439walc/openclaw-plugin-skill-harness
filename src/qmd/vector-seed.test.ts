import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createStore } from "@wei840222/qmd";
import { afterEach, describe, expect, it } from "vitest";
import { seedVectorsFromSources } from "./vector-seed.js";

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

async function createMockEmbeddingServer() {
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
  it("reuses unchanged vectors, preserves building status, and enforces strict document visibility isolation", async () => {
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
      const embedRes = await sourceStore.embed();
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
      const embedRes = await targetStore.embed();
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

  it("safely falls back when source databases are missing, corrupt, or incompatible", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skill-harness-vec-bad-"));
    roots.push(root);
    const server = await createMockEmbeddingServer();

    // Corrupt file
    const corruptPath = path.join(root, "corrupt.sqlite");
    await writeFile(corruptPath, "not a sqlite database at all", "utf8");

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
      await incompatStore.embed();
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
        incompatPath,
      ]);
      expect(seeded).toEqual({ seededDocs: 0, seededChunks: 0 });
      // Target DB must remain clean so normal full embed succeeds.
      const embedRes = await targetStore.embed();
      expect(embedRes.errors).toBe(0);
      expect(embedRes.docsProcessed).toBe(1);
    } finally {
      await targetStore.close();
    }
  });
});
