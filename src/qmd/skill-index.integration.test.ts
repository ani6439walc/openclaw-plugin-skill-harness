import { DEFAULT_SKILL_SEARCH, resolveConfig } from "../config.js";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { promises as fs } from "node:fs";
import { stat } from "node:fs/promises";
import {
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os, { tmpdir } from "node:os";
import { scheduler } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore, type QMDStore, type StoreOptions } from "@wei840222/qmd";
import { ctx, fixture as promptFixture } from "../hooks/prompt.test-helper.js";
import { withFileLock } from "../file-utils.js";
import { clearSkillIndexCache } from "../skills/index.js";
import type { AvailableSkill } from "../skills/types.js";
import type { ResolvedQmdConfig } from "../types.js";
import { updateIndexInWorker } from "./index-update.js";
import { createSkillQmdIndex } from "./skill-index.js";
import { readSnapshotMetadata } from "./snapshot-metadata.js";

vi.mock("./index-update.js", { spy: true });

const roots: string[] = [];
const servers: Server[] = [];

interface EmbeddingFixture {
  baseUrl: string;
  inputs: string[][];
  requests: Array<Record<string, unknown>>;
  expansionCalls: number;
  failNextEmbeddingRequests(count: number): void;
}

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

async function createEmbeddingFixture(
  expand?: () => string | Promise<string>,
): Promise<EmbeddingFixture> {
  const inputs: string[][] = [];
  const requests: Array<Record<string, unknown>> = [];
  let remainingFailures = 0;
  let expansionCalls = 0;
  const server = createServer((request, response) => {
    if (
      expand &&
      request.method === "POST" &&
      request.url === "/v1/chat/completions"
    ) {
      request.resume();
      expansionCalls++;
      void Promise.resolve(expand()).then((content) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ choices: [{ message: { content } }] }));
      });
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      if (request.method !== "POST" || request.url !== "/v1/embeddings") {
        response.writeHead(404).end();
        return;
      }
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        input: unknown;
        model: unknown;
        dimensions: unknown;
        output_dimension: unknown;
      };
      requests.push(parsed);
      const batch = Array.isArray(parsed.input)
        ? parsed.input.filter(
            (value): value is string => typeof value === "string",
          )
        : [];
      inputs.push(batch);
      if (remainingFailures > 0) {
        remainingFailures -= 1;
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            object: "list",
            model:
              typeof parsed.model === "string"
                ? parsed.model
                : "text-embedding-3-small",
            data: [],
            usage: { prompt_tokens: 0, total_tokens: 0 },
          }),
        );
        return;
      }
      const dimension =
        typeof parsed.output_dimension === "number"
          ? parsed.output_dimension
          : typeof parsed.dimensions === "number"
            ? parsed.dimensions
            : 1536;
      const model =
        typeof parsed.model === "string"
          ? parsed.model
          : "text-embedding-3-small";
      const data = batch.map((text, index) => {
        const seed = [...text].reduce(
          (total, character) => total + character.charCodeAt(0),
          1,
        );
        return {
          object: "embedding",
          index,
          embedding: Array.from(
            { length: dimension },
            (_, offset) => ((seed + offset + 1) % 997) / 997,
          ),
        };
      });
      const promptTokens = batch.reduce(
        (total, text) => total + Buffer.byteLength(text),
        0,
      );
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          object: "list",
          model,
          data,
          usage: { prompt_tokens: promptTokens, total_tokens: promptTokens },
        }),
      );
    });
  });
  servers.push(server);
  const { promise: listening, resolve, reject } = Promise.withResolvers<void>();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => resolve());
  await listening;
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("missing server address");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    inputs,
    requests,
    get expansionCalls() {
      return expansionCalls;
    },
    failNextEmbeddingRequests(count) {
      remainingFailures = count;
    },
  };
}

async function createSkill(params: {
  name: string;
  description: string;
  body: string;
}): Promise<AvailableSkill> {
  const root = await mkdtemp(
    path.join(tmpdir(), "skill-harness-real-qmd-skill-"),
  );
  roots.push(root);
  const directory = path.join(root, params.name);
  await mkdir(directory, { recursive: true });
  const location = path.join(directory, "SKILL.md");
  await writeFile(
    location,
    `---\nname: ${params.name}\ndescription: ${params.description}\n---\n\n${params.body}\n`,
    "utf8",
  );
  return {
    name: params.name,
    description: params.description,
    location,
    source: "workspace",
  };
}

function configFor(baseUrl: string): ResolvedQmdConfig {
  return {
    timeoutMs: 5_000,
    indexRefreshIntervalSeconds: 300,
    embedding: {
      baseUrl,
      model: "text-embedding-3-small",
      apiKey: "test-key",
      dimension: 1536,
    },
    expansion: {
      baseUrl,
      model: "test-expansion",
      apiKey: "test-key",
    },
    skills: {
      search: {
        ...DEFAULT_SKILL_SEARCH,
        collectionWeights: { nameMatch: 4, meta: 2, body: 1, references: 0.5 },
      },
    },
  };
}

async function waitUntil(
  condition: () => boolean | Promise<boolean>,
  message: string,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await scheduler.yield();
  }
  throw new Error(message);
}

function flattenedInputs(fixture: EmbeddingFixture, from = 0): string[] {
  return fixture.inputs.slice(from).flat();
}

it.each(["stopAdmission", "close"] as const)(
  "%s lets the lexical refresh drain before releasing the build lock and skips publication",
  async (stop) => {
    const dataRoot = await mkdtemp(path.join(tmpdir(), "qmd-skill-abort-"));
    roots.push(dataRoot);
    const started = Promise.withResolvers<{
      root: string;
      signal: AbortSignal;
    }>();
    const finishWorker = Promise.withResolvers<void>();
    vi.mocked(updateIndexInWorker).mockImplementationOnce(
      async ({ dbPath }, options) => {
        const signal = options?.shutdownSignal;
        if (!signal) {
          started.reject(new Error("missing index cancellation signal"));
          return;
        }
        started.resolve({ root: path.dirname(dbPath), signal });
        await finishWorker.promise;
      },
    );
    const index = createSkillQmdIndex({
      dataRoot,
      config: () => configFor("https://embedding.example.test"),
    });
    let closing: Promise<void> | undefined;
    try {
      index.schedule("main", { skills: [], sourceRoots: ["/fixture"] });
      const { root, signal } = await started.promise;
      if (stop === "close") closing = index.close();
      else index.stopAdmission();
      expect(signal.aborted).toBe(true);
      expect(
        await withFileLock(root, async () => true, { maxWaitMs: 0 }),
      ).toBeUndefined();
      finishWorker.resolve();
      await (closing ??= index.close());
      expect(readSnapshotMetadata(root)).toMatchObject({
        lexicalReady: false,
        ready: false,
      });
      expect(await withFileLock(root, async () => true, { maxWaitMs: 0 })).toBe(
        true,
      );
    } finally {
      finishWorker.resolve();
      await (closing ?? index.close());
    }
  },
);

async function createManagedSearchFixture(baseUrl: string) {
  const dataRoot = await mkdtemp(path.join(tmpdir(), "qmd-managed-reader-"));
  roots.push(dataRoot);
  const skill = await createSkill({
    name: "reader",
    description: "relevantreaderterm",
    body: "relevantreaderterm",
  });
  const refs = path.join(path.dirname(skill.location), "references");
  await mkdir(refs);
  await writeFile(path.join(refs, "ref.md"), "# relevantreaderterm\n");
  let config = configFor(baseUrl);
  const index = createSkillQmdIndex({ dataRoot, config: () => config });
  const catalog = path.join(dataRoot, "qmd/skills");
  const schedule = () => index.schedule("main", { skills: [skill] });
  try {
    schedule();
    const readReadyRoot = async () => {
      try {
        const { fingerprint } = JSON.parse(
          await readFile(path.join(catalog, "agents/main.json"), "utf8"),
        ) as { fingerprint: string };
        const root = path.join(catalog, "indexes", fingerprint);
        return readSnapshotMetadata(root)?.ready ? root : undefined;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    };
    let root: string | undefined;
    await waitUntil(
      async () => Boolean((root = await readReadyRoot())),
      "managed index publication",
    );
    const activeRoot = root!;
    return {
      index,
      dataRoot,
      root: activeRoot,
      dbPath: path.join(activeRoot, "skill-search.sqlite"),
      skill,
      schedule,
      moveExpansionTo(url: string) {
        config = {
          ...config,
          expansion: { ...config.expansion, baseUrl: url },
        };
      },
      search(query: string) {
        return index.search({
          agentId: "main",
          query: "expand: " + query,
          limit: 5,
        });
      },
    };
  } catch (error) {
    await index.close();
    throw error;
  }
}

it("serves a cold hybrid query while a worker holds the SQLite writer lock", async () => {
  vi.stubEnv("QMD_SQLITE_BUSY_TIMEOUT", "100");
  let fixture:
    Awaited<ReturnType<typeof createManagedSearchFixture>> | undefined;
  let writer: Worker | undefined;
  try {
    const provider = await createEmbeddingFixture(
      () => "lex: relevantreaderterm",
    );
    fixture = await createManagedSearchFixture(provider.baseUrl);
    writer = new Worker(
      `const { DatabaseSync } = require("node:sqlite");
       const { parentPort, workerData } = require("node:worker_threads");
       const db = new DatabaseSync(workerData);
       db.exec("BEGIN IMMEDIATE");
       parentPort.postMessage("locked");
       parentPort.once("message", () => {
         db.exec("ROLLBACK");
         db.close();
         parentPort.close();
       });`,
      { eval: true, workerData: fixture.dbPath, execArgv: [] },
    );
    expect(await once(writer, "message")).toEqual(["locked"]);
    expect(await fixture.search("cold reader lock query")).toMatchObject([
      { name: "reader" },
    ]);
    expect(provider.expansionCalls).toBe(1);
    const exited = once(writer, "exit");
    writer.postMessage("release");
    expect(await exited).toEqual([0]);
  } finally {
    await writer?.terminate();
    await fixture?.index.close();
    vi.unstubAllEnvs();
  }
});

it("invalidates QMD's warm and in-flight expansions after refresh and endpoint rotation", async () => {
  const releaseExpansion = Promise.withResolvers<string>();
  const term = "lex: relevantreaderterm";
  let holdExpansion = false;
  const provider = await createEmbeddingFixture(() =>
    holdExpansion ? releaseExpansion.promise : term,
  );
  const replacement = await createEmbeddingFixture(() => term);
  const fixture = await createManagedSearchFixture(provider.baseUrl);
  let inflight: ReturnType<typeof fixture.search> | undefined;
  try {
    const warm = "repeat the warm expansion";
    const pending = "repeat the in flight expansion";
    expect(await fixture.search(warm)).toMatchObject([{ name: "reader" }]);
    expect(await fixture.search(warm)).toMatchObject([{ name: "reader" }]);
    expect(provider.expansionCalls).toBe(1);

    holdExpansion = true;
    inflight = fixture.search(pending);
    await waitUntil(() => provider.expansionCalls === 2, "in-flight expansion");
    const original = readSnapshotMetadata(fixture.root)?.signature;
    await writeFile(
      fixture.skill.location,
      "# relevantreaderterm\nBody changed.\n",
    );
    fixture.schedule();
    await waitUntil(() => {
      const snapshot = readSnapshotMetadata(fixture.root);
      return snapshot?.ready === true && original !== snapshot.signature;
    }, "updated snapshot publication");
    holdExpansion = false;
    releaseExpansion.resolve(term);
    await inflight;
    expect(await fixture.search(warm)).toMatchObject([{ name: "reader" }]);
    expect(await fixture.search(pending)).toMatchObject([{ name: "reader" }]);
    expect(provider.expansionCalls).toBe(4);

    const writer = await createStore({ dbPath: fixture.dbPath });
    try {
      const key = writer.internal.getCacheKey("expandQuery", {
        query: warm,
        model: configFor(provider.baseUrl).expansion.model,
        noHyde: true,
      });
      writer.internal.setCachedResult(
        key,
        JSON.stringify([{ type: "lex", query: "legacy" }]),
      );
    } finally {
      await writer.close();
    }
    fixture.moveExpansionTo(replacement.baseUrl);
    expect(await fixture.search(warm)).toMatchObject([{ name: "reader" }]);
    expect(replacement.expansionCalls).toBe(1);
  } finally {
    releaseExpansion.resolve(term);
    await inflight;
    await fixture.index.close();
  }
});

it("invalidates warm and late expansions in a separate native discovery reader", async () => {
  const lateExpansion = Promise.withResolvers<string>();
  const term = "lex: relevantreaderterm";
  let holdExpansion = false;
  const provider = await createEmbeddingFixture(() =>
    holdExpansion ? lateExpansion.promise : term,
  );
  const builder = await createManagedSearchFixture(provider.baseUrl);
  const discovery = createSkillQmdIndex({
    dataRoot: builder.dataRoot,
    config: () => configFor(provider.baseUrl),
    readOnly: true,
  });
  const search = (query: string) =>
    discovery.search({ agentId: "main", query: "expand: " + query, limit: 5 });
  let pending: ReturnType<typeof search> | undefined;
  try {
    const warm = "separate reader warm query";
    const inflight = "separate reader late query";
    expect(await search(warm)).toMatchObject([{ name: "reader" }]);
    expect(await search(warm)).toMatchObject([{ name: "reader" }]);
    expect(provider.expansionCalls).toBe(1);
    holdExpansion = true;
    pending = search(inflight);
    await waitUntil(
      () => provider.expansionCalls === 2,
      "discovery expansion in flight",
    );

    const original = readSnapshotMetadata(builder.root)?.signature;
    await writeFile(
      builder.skill.location,
      "# relevantreaderterm\nChanged content.\n",
    );
    builder.schedule();
    await waitUntil(() => {
      const snapshot = readSnapshotMetadata(builder.root);
      return snapshot?.ready === true && snapshot.signature !== original;
    }, "builder publication at the existing fingerprint");

    holdExpansion = false;
    expect(await search(warm)).toMatchObject([{ name: "reader" }]);
    expect(provider.expansionCalls).toBe(3);
    // This older provider response finishes after the discovery reader saw the new version.
    lateExpansion.resolve(term);
    expect(await pending).toMatchObject([{ name: "reader" }]);
    expect(await search(inflight)).toMatchObject([{ name: "reader" }]);
    expect(provider.expansionCalls).toBe(4);
    await search(inflight);
    expect(provider.expansionCalls).toBe(4);
  } finally {
    lateExpansion.resolve(term);
    await pending;
    await discovery.close();
    await builder.index.close();
  }
});

it("rejects an interrupted CJK build and keeps the incomplete snapshot unavailable after reopening", async () => {
  const provider = await createEmbeddingFixture(
    () => "lex: relevantreaderterm",
  );
  const fixture = await createManagedSearchFixture(provider.baseUrl);
  const reopen = (readOnly: boolean) =>
    createSkillQmdIndex({
      dataRoot: fixture.dataRoot,
      readOnly,
      config: () => configFor(provider.baseUrl),
    });
  try {
    const writer = await createStore({ dbPath: fixture.dbPath });
    try {
      // Simulate a terminated worker whose rebuild still belongs to this PID.
      const db = writer.internal.db;
      const id = "f2a93b04-7a54-449f-96a8-b1ac58743f1d";
      const now = Date.now();
      db.prepare(
        `INSERT INTO cjk_index_builds (
           build_id, state, base_mutation_seq, applied_mutation_seq,
           analyzer_fingerprint, owner_pid, lease_expires_at,
           words_table, bigrams_table, started_at, updated_at
         ) VALUES (?, 'building', 0, 0, 'fixture', ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        process.pid,
        now - 1,
        "documents_fts_words_build_f2a93b047a54449f96a8",
        "documents_fts_bigrams_build_f2a93b047a54449f96a8",
        now,
        now,
      );
      db.prepare(
        "UPDATE cjk_index_state SET active_build_id = ?, status = 'building'",
      ).run(id);
    } finally {
      await writer.close();
    }

    await writeFile(
      fixture.skill.location,
      "# relevantreaderterm\nPending rebuild.\n",
    );
    fixture.schedule();
    await waitUntil(
      () => fixture.index.getStatus("main") === "failed",
      "busy CJK rebuild rejection",
    );
    expect(readSnapshotMetadata(fixture.root)).toMatchObject({
      lexicalReady: false,
      ready: false,
    });
    expect(await fixture.search("relevantreaderterm")).toBeUndefined();
    await fixture.index.close();

    for (const readOnly of [false, true]) {
      const next = reopen(readOnly);
      try {
        expect(
          await next.search({
            agentId: "main",
            query: "relevantreaderterm",
            limit: 5,
          }),
        ).toBeUndefined();
        expect(next.getStatus("main")).not.toBe("ready");
      } finally {
        await next.close();
      }
    }
  } finally {
    await fixture.index.close();
  }
});

function putIndexInV1Layout(store: QMDStore) {
  const db = store.internal.db;
  const vectors = db
    .prepare(
      `SELECT r.hash, r.seq, v.embedding
     FROM vector_rows r JOIN vectors_by_collection v ON v.rowid = r.id`,
    )
    .all() as Array<{ hash: string; seq: number; embedding: Uint8Array }>;
  expect(vectors.length).toBeGreaterThan(0);
  db.exec(
    "CREATE VIRTUAL TABLE vectors_vec USING vec0(hash_seq TEXT PRIMARY KEY, embedding float[1536] distance_metric=cosine)",
  );
  const insert = db.prepare(
    "INSERT OR IGNORE INTO vectors_vec (hash_seq, embedding) VALUES (?, ?)",
  );
  for (const row of vectors) {
    insert.run(`${row.hash}_${row.seq}`, row.embedding);
  }
  db.exec(
    "DROP TABLE vectors_by_collection; DROP TABLE vector_rows; DROP TABLE vector_collection_ids; PRAGMA user_version = 1",
  );
}

describe("QMD vector layout upgrade", () => {
  it("converts a persisted skill index on writable open without reembedding", async () => {
    const fixture = await createEmbeddingFixture();
    const dataRoot = await mkdtemp(path.join(tmpdir(), "qmd-skill-layout-"));
    roots.push(dataRoot);
    const config = () => configFor(fixture.baseUrl);
    const skill = await createSkill({
      name: "layout-upgrade",
      description: "Vector layout upgrade guidance",
      body: "Preserve layoutupgrademarker vectors during upgrades.",
    });
    let buildOptions: StoreOptions | undefined;
    let embedded = false;
    const initial = createSkillQmdIndex({
      dataRoot,
      config,
      createStore: async (options) => {
        buildOptions = options;
        const store = await createStore(options);
        const embed = store.embed.bind(store);
        store.embed = async (options) => {
          const result = await embed(options);
          embedded = true;
          return result;
        };
        return store;
      },
    });
    try {
      initial.schedule("main", {
        skills: [skill],
        sourceRoots: [path.dirname(skill.location)],
      });
      await waitUntil(() => embedded, "initial skill vector layout");
    } finally {
      await initial.close();
    }
    expect(buildOptions).toBeDefined();
    type VectorRow = {
      hash: string;
      seq: number;
      collection: string;
      embedding: Uint8Array;
    };
    const vectors = (store: QMDStore) =>
      (
        store.internal.db
          .prepare(
            `
        SELECT r.hash, r.seq, c.name AS collection, v.embedding
        FROM vector_rows r
        JOIN vector_collection_ids c ON c.id = r.collection_id
        JOIN vectors_by_collection v ON v.rowid = r.id
        ORDER BY r.hash, r.seq, c.name
      `,
          )
          .all() as VectorRow[]
      ).map((row) => ({
        ...row,
        embedding: Buffer.from(row.embedding).toString("hex"),
      }));
    const persisted = async (store: QMDStore) => ({
      identity: store.internal.db
        .prepare("SELECT * FROM embedding_index_state")
        .all(),
      chunks: store.internal.db
        .prepare("SELECT * FROM content_vectors ORDER BY hash, seq")
        .all(),
      documents: store.internal.db
        .prepare("SELECT * FROM documents ORDER BY id")
        .all(),
      collections: await store.listCollections(),
      vectors: vectors(store),
    });
    const seed = await createStore(buildOptions!);
    let expected: Awaited<ReturnType<typeof persisted>>;
    try {
      expected = await persisted(seed);
      putIndexInV1Layout(seed);
    } finally {
      await seed.close();
    }

    const mappingPath = path.join(
      dataRoot,
      "qmd",
      "skills",
      "agents",
      "main.json",
    );
    const mapping = await readFile(mappingPath, "utf8");
    const requestsBeforeReopen = fixture.requests.length;
    const opened: Array<{ options: StoreOptions; store: QMDStore }> = [];
    const trackedStore = async (options: StoreOptions) => {
      const store = await createStore(options);
      opened.push({ options, store });
      vi.spyOn(store, "update");
      vi.spyOn(store, "embed");
      // The index search exercises the publication mapping without embedding a search query.
      store.search = (options) =>
        store.searchLex(options.query ?? "", {
          collection: options.collection,
          limit: options.limit,
        });
      return store;
    };
    const query = { agentId: "main", query: "layoutupgrademarker", limit: 5 };
    const discovery = createSkillQmdIndex({
      dataRoot,
      config,
      createStore: trackedStore,
      readOnly: true,
    });
    let full: ReturnType<typeof createSkillQmdIndex> | undefined;
    let fresh: ReturnType<typeof createSkillQmdIndex> | undefined;
    try {
      expect(
        (await discovery.search(query))?.map(({ name }) => name),
      ).toContain(skill.name);
      expect(opened.map(({ options }) => options.readOnly)).toEqual([true]);
      const readOnly = opened[0]!.store;
      const version = () =>
        readOnly.internal.db.prepare("PRAGMA user_version").get();
      const vectorTables = () =>
        readOnly.internal.db
          .prepare(
            "SELECT name FROM sqlite_master WHERE name IN ('vectors_vec', 'vectors_by_collection')",
          )
          .all();
      expect(version()).toEqual({ user_version: 1 });
      expect(vectorTables()).toEqual([{ name: "vectors_vec" }]);
      expect(
        await readOnly.searchVector(query.query, { collection: "skill-body" }),
      ).toEqual([]);
      expect(fixture.requests).toHaveLength(requestsBeforeReopen);
      expect(await readFile(mappingPath, "utf8")).toBe(mapping);

      full = createSkillQmdIndex({
        dataRoot,
        config,
        createStore: trackedStore,
      });
      expect((await full.search(query))?.map(({ name }) => name)).toContain(
        skill.name,
      );
      expect(version()).toEqual({ user_version: 2 });
      expect(vectorTables()).toEqual([{ name: "vectors_by_collection" }]);
      expect(await persisted(readOnly)).toEqual(expected);
      expect(fixture.requests).toHaveLength(requestsBeforeReopen);
      expect(await readFile(mappingPath, "utf8")).toBe(mapping);

      fresh = createSkillQmdIndex({
        dataRoot,
        config,
        createStore: trackedStore,
        readOnly: true,
      });
      expect((await fresh.search(query))?.map(({ name }) => name)).toContain(
        skill.name,
      );
      expect(opened.map(({ options }) => options.readOnly === true)).toEqual([
        true,
        false,
        true,
      ]);
      expect(
        await opened[2]!.store.searchVector(query.query, {
          collection: "skill-body",
        }),
      ).not.toHaveLength(0);
      for (const { store } of opened) {
        expect(store.update).not.toHaveBeenCalled();
        expect(store.embed).not.toHaveBeenCalled();
      }
    } finally {
      await fresh?.close();
      await full?.close();
      await discovery.close();
    }
  }, 30_000);

  it("migrates an unchanged v1 snapshot on native Gateway reopen and retains vector hits", async () => {
    const provider = await createEmbeddingFixture();
    const fixture = await createManagedSearchFixture(provider.baseUrl);
    await fixture.index.close();
    const seed = await createStore({ dbPath: fixture.dbPath });
    try {
      putIndexInV1Layout(seed);
    } finally {
      await seed.close();
    }

    const reopened = createSkillQmdIndex({
      dataRoot: fixture.dataRoot,
      config: () => configFor(provider.baseUrl),
    });
    const observer = await createStore({
      dbPath: fixture.dbPath,
      readOnly: true,
    });
    try {
      const before = provider.requests.length;
      const snapshot = readSnapshotMetadata(fixture.root);
      const version = () =>
        observer.internal.db.prepare("PRAGMA user_version").get()?.user_version;
      const search = () =>
        reopened.search({
          agentId: "main",
          query: "lex: vectoronlyprobe",
          limit: 5,
          includeEvidence: true,
        });
      expect(version()).toBe(1);
      expect(await search()).toBeUndefined();
      expect(version()).toBe(1);
      reopened.schedule("main", { skills: [fixture.skill] });
      await waitUntil(
        async () =>
          version() === 2 &&
          (await withFileLock(fixture.root, async () => true, {
            maxWaitMs: 0,
          })) === true,
        "native v1 migration completed under the build lock",
      );
      expect(provider.requests).toHaveLength(before);
      expect(readSnapshotMetadata(fixture.root)).toEqual(snapshot);
      expect(await search()).toMatchObject([
        {
          name: "reader",
          evidence: expect.arrayContaining([
            expect.objectContaining({
              explain: expect.objectContaining({
                vectorScores: [expect.any(Number)],
                ftsScores: [],
              }),
            }),
          ]),
        },
      ]);
    } finally {
      await observer.close();
      await reopened.close();
    }
  }, 30_000);
});

describe("createSkillQmdIndex real QMD integration", () => {
  it("refreshes a live discovery mapping using read-only real SQLite stores", async () => {
    const fixture = await createEmbeddingFixture();
    const dataRoot = await mkdtemp(
      path.join(tmpdir(), "skill-discovery-real-qmd-"),
    );
    roots.push(dataRoot);
    const alpha = await createSkill({
      name: "alpha",
      description: "Alpha skill",
      body: "alphadiscoverymarker",
    });
    const beta = await createSkill({
      name: "beta",
      description: "Beta skill",
      body: "betadiscoverymarker",
    });
    let publications = 0;
    const modes: Array<boolean | undefined> = [];
    const trackedStore = async (options: StoreOptions): Promise<QMDStore> => {
      modes.push(options.readOnly);
      const store = await createStore(options);
      store.search = async (query) =>
        store.searchLex(query.query ?? "", {
          collection: query.collection,
          limit: query.limit,
        });
      const embed = store.embed.bind(store);
      store.embed = async (options) => {
        const result = await embed(options);
        publications += 1;
        return result;
      };
      return store;
    };
    const full = createSkillQmdIndex({
      dataRoot,
      config: () => configFor(fixture.baseUrl),
      createStore: trackedStore,
    });
    const discovery = createSkillQmdIndex({
      dataRoot,
      readOnly: true,
      config: () => configFor(fixture.baseUrl),
      createStore: trackedStore,
    });
    const search = (query: string) =>
      discovery.search({ agentId: "main", query, limit: 5 });
    try {
      expect(await search("alphadiscoverymarker")).toBeUndefined();
      full.schedule("main", {
        skills: [alpha],
        sourceRoots: [path.dirname(alpha.location)],
      });
      await waitUntil(
        () => publications === 1 && full.getStatus("main") === "ready",
        "alpha publication",
      );
      await waitUntil(
        async () =>
          (await search("alphadiscoverymarker"))?.some(
            (hit) => hit.name === "alpha",
          ) === true,
        "discovery alpha recovery",
      );
      full.schedule("main", {
        skills: [beta],
        sourceRoots: [path.dirname(beta.location)],
      });
      await waitUntil(
        () => publications === 2 && full.getStatus("main") === "ready",
        "beta publication",
      );
      await waitUntil(
        async () =>
          (await search("betadiscoverymarker"))?.some(
            (hit) => hit.name === "beta",
          ) === true,
        "discovery beta switch",
      );
      expect(await search("alphadiscoverymarker")).toEqual([]);
      expect(modes.filter((mode) => mode === true)).toHaveLength(2);
      expect(publications).toBe(2);
    } finally {
      await discovery.close();
      await full.close();
    }
  });

  it("keeps the published mapping through a scanner EIO and recovers body-only routing", async () => {
    const fixture = await createEmbeddingFixture();
    const dataRoot = await mkdtemp(path.join(tmpdir(), "qmd-routing-catalog-"));
    roots.push(dataRoot);
    const query = "copperfieldmarker";
    const index = createSkillQmdIndex({
      dataRoot,
      config: () => configFor(fixture.baseUrl),
      createStore: async (options) => {
        const store = await createStore(options);
        store.search = async (input) =>
          (
            await store.searchLex(input.query ?? "", {
              collection: input.collection,
              limit: input.limit,
            })
          ).map((hit) => ({ ...hit, explain: { ftsScores: [0.9] } }));
        return store;
      },
    });
    const routing = promptFixture(dataRoot);
    const skillRoot = path.join(dataRoot, "workspace", "skills");
    const location = path.join(skillRoot, "fixture", "SKILL.md");
    const skill = { name: "fixture", description: "Fixture skill.", location };
    await writeFile(
      location,
      `---
name: fixture
description: Fixture skill.
---

${query}
`,
    );
    vi.spyOn(os, "homedir").mockReturnValue(path.join(dataRoot, "home"));
    clearSkillIndexCache();
    routing.getWorkingSetSkills.mockResolvedValue([]);
    routing.setConfig(
      resolveConfig({
        skills: { includeWorkspaceSkills: false, includeWorkshopSkills: false },
      }),
    );
    routing.search.mockImplementation(index.search);
    try {
      index.schedule("main", { skills: [skill] });
      await waitUntil(
        () => index.getStatus("main") === "ready",
        "initial routing catalog publication",
      );
      const mappingPath = path.join(
        dataRoot,
        "qmd",
        "skills",
        "agents",
        "main.json",
      );
      const mapping = await readFile(mappingPath, "utf8");
      expect(JSON.parse(mapping).allowedSkillNames).toEqual(["fixture"]);
      const readDirectory = fs.readdir;
      let scanAttempts = 0;
      const scan = vi.spyOn(fs, "readdir").mockImplementation((...args) => {
        if (args[0] === skillRoot && ++scanAttempts === 1) {
          return Promise.reject(
            Object.assign(new Error("temporary I/O failure"), { code: "EIO" }),
          );
        }
        return Reflect.apply(readDirectory, fs, args);
      });
      const event = {
        prompt: query,
        messages: [{ role: "user", content: query }],
      };

      await routing.handlers.onBeforePromptBuild(
        { ...event, currentUserMessageId: "catalog-failure" },
        ctx,
      );
      expect(scanAttempts).toBe(1);
      expect(routing.search).not.toHaveBeenCalled();
      expect(routing.selector).not.toHaveBeenCalled();
      expect(await readFile(mappingPath, "utf8")).toBe(mapping);

      await routing.handlers.onBeforePromptBuild(
        { ...event, currentUserMessageId: "catalog-recovery" },
        { ...ctx, runId: "catalog-recovery" },
      );
      expect(scan).toHaveBeenCalled();
      expect(scanAttempts).toBe(2);
      expect(routing.search).toHaveBeenCalledTimes(1);
      expect(await routing.search.mock.results[0].value).toMatchObject([
        { name: "fixture", evidence: [{ collection: "skill-body" }] },
      ]);
      expect(routing.selector).toHaveBeenCalledWith(
        expect.objectContaining({
          candidateSkills: [expect.objectContaining({ name: "fixture" })],
        }),
      );
      expect(await readFile(mappingPath, "utf8")).toBe(mapping);
    } finally {
      await routing.handlers.disposePromptWork();
      await routing.handlers.reviewScheduler.dispose();
      await index.close();
    }
  });

  it("rebuilds stale catalogs and retires idle stores with periodic refresh disabled", async () => {
    const fixture = await createEmbeddingFixture();
    const dataRoot = await mkdtemp(
      path.join(tmpdir(), "qmd-catalog-recovery-"),
    );
    roots.push(dataRoot);
    const previous = await createSkill({
      name: "alpha",
      description: "Original skill",
      body: "copperfieldmarker",
    });
    const replacement = await createSkill({
      name: "beta",
      description: "Replacement skill",
      body: "silverlinemarker",
    });
    const third = await createSkill({
      name: "gamma",
      description: "Third skill",
      body: "goldenfieldmarker",
    });
    let completedEmbeds = 0;
    let originalFingerprint: string | undefined;
    let searching = false;
    const releaseSearch = Promise.withResolvers<void>();
    const releaseClose = Promise.withResolvers<void>();
    const closing = new Set<string>();
    const stores = new Map<string, QMDStore>();
    const config = () => ({
      ...configFor(fixture.baseUrl),
      indexRefreshIntervalSeconds: 0,
    });
    const index = createSkillQmdIndex({
      dataRoot,
      config,
      createStore: async (options) => {
        const store = await createStore(options);
        const fingerprint = path.basename(path.dirname(options.dbPath!));
        stores.set(fingerprint, store);
        store.search = async (input) => {
          if (
            input.expansionContext === "hold" &&
            input.collection === "skill-body"
          ) {
            searching = true;
            await releaseSearch.promise;
          }
          return store.searchLex(input.query ?? "", {
            collection: input.collection,
            limit: input.limit,
          });
        };
        const close = store.close.bind(store);
        store.close = vi.fn(async () => {
          closing.add(fingerprint);
          if (fingerprint === originalFingerprint) await releaseClose.promise;
          await close();
        });
        const embed = store.embed.bind(store);
        store.embed = async (input) => {
          const result = await embed(input);
          completedEmbeds++;
          return result;
        };
        return store;
      },
    });
    const search = (query: string, visibleSkills: readonly AvailableSkill[]) =>
      index.search({ agentId: "main", query, limit: 5, visibleSkills });
    const catalogRoot = path.join(dataRoot, "qmd", "skills");
    const fingerprintFor = async (agent: string) => {
      const raw = await readFile(
        path.join(catalogRoot, "agents", agent + ".json"),
        "utf8",
      );
      return (JSON.parse(raw) as { fingerprint: string }).fingerprint;
    };
    const leasesFor = (fingerprint: string) =>
      readdir(path.join(catalogRoot, "leases", fingerprint));
    let activeSearch: ReturnType<typeof index.search> | undefined;

    try {
      index.schedule("main", { skills: [previous] });
      await waitUntil(
        () => completedEmbeds === 1 && index.getStatus("main") === "ready",
        "initial catalog publication",
      );
      expect(await search("copperfieldmarker", [previous])).toMatchObject([
        { name: "alpha" },
      ]);
      const original = await fingerprintFor("main");
      originalFingerprint = original;
      index.schedule("peer", { skills: [previous] });
      await waitUntil(
        () => index.getStatus("peer") === "ready",
        "shared catalog publication",
      );
      expect(await fingerprintFor("peer")).toBe(original);

      const visibleSkills = [replacement];
      expect(
        await Promise.all([
          search("copperfieldmarker", visibleSkills),
          search("silverlinemarker", visibleSkills),
        ]),
      ).toEqual([undefined, undefined]);

      await waitUntil(
        () => completedEmbeds === 2 && index.getStatus("main") === "ready",
        "automatic rebuild of the changed catalog",
      );
      expect(await search("silverlinemarker", visibleSkills)).toMatchObject([
        { name: "beta" },
      ]);
      expect(await search("copperfieldmarker", visibleSkills)).toEqual([]);
      const replaced = await fingerprintFor("main");
      expect(stores.get(original)?.close).not.toHaveBeenCalled();
      expect(await leasesFor(original)).toHaveLength(1);

      activeSearch = index.search({
        agentId: "peer",
        query: "copperfieldmarker",
        limit: 5,
        visibleSkills: [previous],
        expansionContext: "hold",
      });
      await waitUntil(() => searching, "old catalog search admission");
      index.schedule("peer", { skills: [third] });
      await waitUntil(
        () => completedEmbeds === 3 && index.getStatus("peer") === "ready",
        "third catalog publication",
      );
      const current = await fingerprintFor("peer");
      expect(stores.get(original)?.close).not.toHaveBeenCalled();
      expect(await leasesFor(original)).toHaveLength(1);

      releaseSearch.resolve();
      expect(await activeSearch).toMatchObject([{ name: "alpha" }]);
      await waitUntil(
        () => closing.has(original),
        "drained original store close",
      );
      expect(await leasesFor(original)).toHaveLength(1);
      releaseClose.resolve();
      await waitUntil(
        async () => (await leasesFor(original)).length === 0,
        "original lease release",
      );

      expect(await search("goldenfieldmarker", [third])).toBeUndefined();
      await waitUntil(
        async () => (await fingerprintFor("main")) === current,
        "reuse of the third catalog",
      );
      await waitUntil(
        async () => (await leasesFor(replaced)).length === 0,
        "second lease release",
      );
      expect(stores.get(original)?.close).toHaveBeenCalledTimes(1);
      expect(stores.get(replaced)?.close).toHaveBeenCalledTimes(1);
      expect(stores.get(current)?.close).not.toHaveBeenCalled();
      expect(await leasesFor(current)).toHaveLength(1);
    } finally {
      releaseSearch.resolve();
      releaseClose.resolve();
      await activeSearch;
      await index.close();
    }
    expect(completedEmbeds).toBe(3);
  });

  it("incrementally embeds changes within a catalog and reuses published partitions", async () => {
    const fixture = await createEmbeddingFixture();
    const dataRoot = await mkdtemp(
      path.join(tmpdir(), "skill-harness-real-qmd-index-"),
    );
    roots.push(dataRoot);
    const alpha = await createSkill({
      name: "alpha",
      description: "Alpha integration skill",
      body: "alphaversionone integration marker",
    });
    const beta = await createSkill({
      name: "beta",
      description: "Beta integration skill",
      body: "betastableterm integration marker",
    });
    const sourceRoots = [path.dirname(path.dirname(alpha.location))];
    const databasePaths: string[] = [];
    let completedEmbeds = 0;
    const createTrackedStore = async (
      options: StoreOptions,
    ): Promise<QMDStore> => {
      databasePaths.push(options.dbPath);
      const store = await createStore(options);
      const searchLex = store.searchLex.bind(store);
      store.search = async (options) =>
        storeSearchFromLex(
          searchLex,
          options.query,
          options.collection,
          options.limit,
        );
      const embed = store.embed.bind(store);
      store.embed = async (embedOptions) => {
        try {
          return await embed(embedOptions);
        } finally {
          completedEmbeds += 1;
        }
      };
      return store;
    };
    const storeSearchFromLex = async (
      searchLex: QMDStore["searchLex"],
      query: string | undefined,
      collection: string | undefined,
      limit: number | undefined,
    ) => {
      if (!query) return [];
      return searchLex(query, { collection, limit });
    };
    const index = createSkillQmdIndex({
      dataRoot,
      config: () => configFor(fixture.baseUrl),
      createStore: createTrackedStore,
      setTimer: () => 0,
      clearTimer: () => undefined,
    });

    index.schedule("main", { skills: [alpha, beta], sourceRoots });
    await waitUntil(
      () => completedEmbeds === 1 || index.getStatus("main") === "failed",
      "initial real QMD embed did not finish",
    );
    expect(
      index.getStatus("main"),
      JSON.stringify({ databasePaths, inputs: fixture.inputs }),
    ).toBe("ready");
    const initialInputs = flattenedInputs(fixture);
    expect(
      initialInputs.some((input) => input.includes("alphaversionone")),
    ).toBe(true);
    expect(
      initialInputs.some((input) => input.includes("betastableterm")),
    ).toBe(true);

    await scheduler.yield();
    const afterInitialRequests = fixture.inputs.length;
    await writeFile(
      alpha.location,
      "---\nname: alpha\ndescription: Alpha integration skill\n---\n\nalphaversiontwo integration marker\n",
      "utf8",
    );
    index.schedule("main", { skills: [alpha, beta], sourceRoots });
    await waitUntil(
      () => completedEmbeds === 2,
      "changed-document embed did not finish",
    );
    const changedInputs = flattenedInputs(fixture, afterInitialRequests);
    expect(
      changedInputs.some((input) => input.includes("alphaversiontwo")),
    ).toBe(true);
    expect(
      changedInputs.some((input) => input.includes("betastableterm")),
    ).toBe(false);

    await scheduler.yield();
    const gamma = await createSkill({
      name: "gamma",
      description: "Gamma integration skill",
      body: "gammanewterm integration marker",
    });
    const afterChangedRequests = fixture.inputs.length;
    index.schedule("main", { skills: [alpha, beta, gamma], sourceRoots });
    await waitUntil(
      () => completedEmbeds === 3,
      "new-document embed did not finish",
    );
    const addedInputs = flattenedInputs(fixture, afterChangedRequests);
    expect(addedInputs.some((input) => input.includes("gammanewterm"))).toBe(
      true,
    );
    expect(addedInputs.some((input) => input.includes("alphaversiontwo"))).toBe(
      false,
    );
    expect(addedInputs.some((input) => input.includes("betastableterm"))).toBe(
      false,
    );

    await scheduler.yield();
    const readMapping = async (agentId: string) =>
      JSON.parse(
        await readFile(
          path.join(dataRoot, "qmd/skills/agents", agentId + ".json"),
          "utf8",
        ),
      );
    const expandedCatalog = await readMapping("main");
    const beforeRemovalRequests = fixture.inputs.length;
    index.schedule("main", { skills: [alpha, beta], sourceRoots });
    await waitUntil(
      async () =>
        (await readMapping("main")).fingerprint !== expandedCatalog.fingerprint,
      "original catalog mapping was not restored",
    );
    expect(completedEmbeds).toBe(3);
    expect(fixture.inputs).toHaveLength(beforeRemovalRequests);

    await scheduler.yield();
    index.schedule("lite", { skills: [beta], sourceRoots });
    await waitUntil(
      async () =>
        Boolean(
          await readFile(
            path.join(dataRoot, "qmd/skills/agents/lite.json"),
            "utf8",
          ).catch(() => undefined),
        ),
      "shared-agent mapping did not publish",
    );
    await waitUntil(
      () => completedEmbeds === 4,
      "subset catalog embed did not finish",
    );
    expect((await readMapping("lite")).fingerprint).not.toBe(
      (await readMapping("main")).fingerprint,
    );
    const mainResults = await index.search({
      agentId: "main",
      query: "alphaversiontwo",
      limit: 5,
    });
    const liteResults = await index.search({
      agentId: "lite",
      query: "alphaversiontwo",
      limit: 5,
    });
    expect(mainResults?.map((result) => result.name)).toContain("alpha");
    expect(liteResults ?? []).toEqual([]);
    expect(new Set(databasePaths).size).toBe(3);

    const documentInputsBeforeRestart = flattenedInputs(fixture).filter(
      (input) =>
        input !== "betastableterm" && input.includes("integration marker"),
    ).length;
    await index.close();

    let restartEmbeds = 0;
    const restarted = createSkillQmdIndex({
      dataRoot,
      config: () => configFor(fixture.baseUrl),
      createStore: async (options) => {
        const store = await createStore(options);
        const searchLex = store.searchLex.bind(store);
        store.search = async (options) =>
          storeSearchFromLex(
            searchLex,
            options.query,
            options.collection,
            options.limit,
          );
        const embed = store.embed.bind(store);
        store.embed = async (embedOptions) => {
          const result = await embed(embedOptions);
          restartEmbeds += 1;
          return result;
        };
        return store;
      },
    });
    const restartedResults = await restarted.search({
      agentId: "main",
      query: "betastableterm",
      limit: 5,
    });
    expect(restartedResults?.map((result) => result.name)).toContain("beta");
    expect(restartEmbeds).toBe(0);
    expect(
      flattenedInputs(fixture).filter(
        (input) =>
          input !== "betastableterm" && input.includes("integration marker"),
      ),
    ).toHaveLength(documentInputsBeforeRestart);
    const requestsBeforeRefresh = fixture.inputs.length;
    restarted.schedule("main", { skills: [alpha, beta], sourceRoots });
    await restarted.close();
    expect(restartEmbeds).toBe(0);
    expect(fixture.inputs).toHaveLength(requestsBeforeRefresh);
  }, 30_000);

  it("keeps lexical search available while real QMD retries pending embeddings", async () => {
    const fixture = await createEmbeddingFixture();
    const dataRoot = await mkdtemp(
      path.join(tmpdir(), "skill-harness-real-qmd-partial-"),
    );
    roots.push(dataRoot);
    const skill = await createSkill({
      name: "partial",
      description: "Partial integration skill",
      body: "partiallexicalterm initial marker",
    });
    const pendingTimers: Array<() => void> = [];
    let store: QMDStore | undefined;
    let completedEmbeds = 0;
    const index = createSkillQmdIndex({
      dataRoot,
      config: () => configFor(fixture.baseUrl),
      createStore: async (options) => {
        store = await createStore(options);
        const searchLex = store.searchLex.bind(store);
        store.search = async (searchOptions) => {
          if (!searchOptions.query) return [];
          return searchLex(searchOptions.query, {
            collection: searchOptions.collection,
            limit: searchOptions.limit,
          });
        };
        const embed = store.embed.bind(store);
        store.embed = async (embedOptions) => {
          try {
            return await embed(embedOptions);
          } finally {
            completedEmbeds += 1;
          }
        };
        return store;
      },
      setTimer: (callback) => {
        pendingTimers.push(callback);
        return callback;
      },
      clearTimer: (timer) => {
        const position = pendingTimers.indexOf(timer as () => void);
        if (position >= 0) pendingTimers.splice(position, 1);
      },
    });
    const sourceRoots = [path.dirname(path.dirname(skill.location))];
    index.schedule("main", { skills: [skill], sourceRoots });
    await waitUntil(
      () => completedEmbeds === 1 || index.getStatus("main") === "failed",
      "initial partial fixture embed did not finish",
    );
    expect(
      index.getStatus("main"),
      JSON.stringify({ hasStore: Boolean(store), inputs: fixture.inputs }),
    ).toBe("ready");

    await scheduler.yield();
    await writeFile(
      skill.location,
      "---\nname: partial\ndescription: Partial integration skill\n---\n\npartiallexicalterm changed marker\n",
      "utf8",
    );
    fixture.failNextEmbeddingRequests(9);
    index.schedule("main", { skills: [skill], sourceRoots });
    await waitUntil(
      () => completedEmbeds === 2,
      "failed real QMD embed did not finish",
    );
    expect(
      pendingTimers.length,
      JSON.stringify({
        status: index.getStatus("main"),
        storeStatus: await store?.getStatus(),
        inputs: fixture.inputs.length,
      }),
    ).toBe(1);

    expect(index.getStatus("main")).toBe("ready");
    expect((await store?.getStatus())?.needsEmbedding).toBeGreaterThan(0);
    const searchable = await index.search({
      agentId: "main",
      query: "partiallexicalterm",
      limit: 5,
    });
    expect(searchable?.map((result) => result.name)).toContain("partial");

    fixture.failNextEmbeddingRequests(0);
    pendingTimers.shift()?.();
    await waitUntil(
      () => completedEmbeds === 3,
      "real QMD retry did not finish",
    );
    expect((await store?.getStatus())?.needsEmbedding).toBe(0);
    expect(index.getStatus("main")).toBe("ready");
    await index.close();
  }, 30_000);
});

describe("Voyage SDK upgrade", () => {
  it("sends native Voyage payloads and shares the configured document cache with another process", async () => {
    const fixture = await createEmbeddingFixture();
    const root = await mkdtemp(path.join(tmpdir(), "voyage-cache-"));
    roots.push(root);
    const skill = await createSkill({
      name: "voyage",
      description: "Voyage fixture",
      body: "voyagecachemarker",
    });
    const config = configFor(fixture.baseUrl);
    config.embedding = {
      ...config.embedding,
      model: "voyage-4",
      dimension: 1024,
    };
    config.embeddingCacheDir = path.join(root, "cache");
    let opened: StoreOptions | undefined;
    let active: QMDStore | undefined;
    let embedded = false;
    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => config,
      createStore: async (options) => {
        opened = options;
        active = await createStore(options);
        const embed = active.embed.bind(active);
        active.embed = async (options) => {
          const result = await embed(options);
          embedded = true;
          return result;
        };
        return active;
      },
    });
    try {
      index.schedule("main", {
        skills: [skill],
        sourceRoots: [path.dirname(skill.location)],
      });
      await waitUntil(() => embedded, "Voyage embedding");
      expect((await active!.getStatus()).needsEmbedding).toBe(0);
      expect(fixture.requests.length).toBeGreaterThan(0);
      expect(
        fixture.requests.every(
          (request) =>
            request.input_type === "document" &&
            request.output_dimension === 1024 &&
            request.model === "voyage-4" &&
            !("dimensions" in request),
        ),
      ).toBe(true);
      expect(
        (
          await stat(
            path.join(
              config.embeddingCacheDir,
              "document-embeddings-v1.sqlite",
            ),
          )
        ).size,
      ).toBeGreaterThan(0);
      const beforeReuse = fixture.requests.length;
      // A fresh process cannot hit the first store's in-memory embedding cache.
      await promisify(execFile)(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
        import { createStore } from "@wei840222/qmd";
        const store = await createStore(JSON.parse(process.argv[1]));
        try {
          await store.update();
          const result = await store.embed();
          if (result.errors || (await store.getStatus()).needsEmbedding) throw new Error("incomplete embedding");
        } finally { await store.close(); }
      `,
          JSON.stringify({
            ...opened,
            dbPath: path.join(root, "second.sqlite"),
          }),
        ],
        { cwd: process.cwd(), timeout: 15_000 },
      );
      expect(fixture.requests).toHaveLength(beforeReuse);
      expect(await active!.searchVector("voyagecachemarker")).not.toHaveLength(
        0,
      );
      expect(fixture.requests.at(-1)).toMatchObject({
        input_type: "query",
        output_dimension: 1024,
        model: "voyage-4",
      });
    } finally {
      await index.close();
    }
  }, 30_000);

  it("requires an explicit one-time rebuild for an OpenAI-compatible Voyage skills database", async () => {
    const fixture = await createEmbeddingFixture();
    const root = await mkdtemp(path.join(tmpdir(), "voyage-upgrade-"));
    roots.push(root);
    const config = configFor(fixture.baseUrl);
    config.embedding = {
      ...config.embedding,
      model: "voyage-4",
      dimension: 1024,
    };
    const skill = await createSkill({
      name: "legacy",
      description: "Legacy Voyage fixture",
      body: "legacyvoyagemarker",
    });
    let opened: StoreOptions | undefined;
    let complete = false;
    // Reproduce 2026.9.30's OpenAI-compatible provider identity and vectors.
    const legacyStore = async (options: StoreOptions) => {
      opened = options;
      const store = await createStore({
        ...options,
        config: {
          ...options.config,
          models: { ...options.config?.models, embed_provider: "openai" },
        },
      });
      const embed = store.embed.bind(store);
      store.embed = async (options) => {
        const result = await embed(options);
        complete = true;
        return result;
      };
      return store;
    };
    const skillIndex = createSkillQmdIndex({
      dataRoot: root,
      config: () => config,
      createStore: legacyStore,
    });
    try {
      skillIndex.schedule("main", {
        skills: [skill],
        sourceRoots: [path.dirname(skill.location)],
      });
      await waitUntil(() => complete, "legacy Voyage fixture");
    } finally {
      await skillIndex.close();
    }
    // The old plugin did not persist a published content signature.
    await rm(path.join(path.dirname(opened!.dbPath), "snapshot.json"));
    expect(fixture.requests.length).toBeGreaterThan(0);
    expect(
      fixture.requests.every(
        (request) => request.dimensions === 1024 && !("input_type" in request),
      ),
    ).toBe(true);
    const reopenedStores: QMDStore[] = [];
    const refreshErrors: unknown[] = [];
    const nativeStore = async (options: StoreOptions) => {
      const store = await createStore(options);
      reopenedStores.push(store);
      const search = store.search.bind(store);
      // Keep real hybrid retrieval but avoid a generator request in this fixture.
      store.search = (options) => search({ ...options, expansion: "skip" });
      const embed = store.embed.bind(store);
      store.embed = async (options) => {
        try {
          return await embed(options);
        } catch (error) {
          refreshErrors.push(error);
          throw error;
        }
      };
      return store;
    };
    const reopen = (readOnly: boolean) => {
      const index = createSkillQmdIndex({
        dataRoot: root,
        config: () => config,
        createStore: nativeStore,
        readOnly,
      });
      index.schedule("main", {
        skills: [skill],
        sourceRoots: [path.dirname(skill.location)],
      });
      return index;
    };
    const query = { agentId: "main", query: "legacyvoyagemarker", limit: 5 };
    const upgraded = reopen(false);
    const requestsBeforeRefresh = fixture.requests.length;
    try {
      await waitUntil(
        () => upgraded.getStatus("main") === "ready",
        "upgraded plugin readiness",
      );
      // Readiness includes lexical retrieval; it does not establish vector compatibility.
      expect(await upgraded.search(query)).not.toHaveLength(0);
      await waitUntil(
        () => refreshErrors.length > 0,
        "incompatible skill refresh",
      );
      expect(refreshErrors[0]).toMatchObject({ code: "IDENTITY_MISMATCH" });
      expect(upgraded.getStatus("main")).toBe("ready");
      expect(fixture.requests).toHaveLength(requestsBeforeRefresh);
      expect(reopenedStores.length).toBeGreaterThan(0);
      for (const store of reopenedStores) {
        expect((await store.getStatus()).diagnostics?.embedding).toMatchObject({
          provider: { id: "voyageai" },
          identity: { compatible: false },
        });
      }
    } finally {
      await upgraded.close();
    }
    const native = await createStore(opened!);
    try {
      expect(
        (await native.getStatus()).diagnostics?.embedding.identity.compatible,
      ).toBe(false);
      const requestsBefore = fixture.requests.length;
      expect(await native.searchVector("legacyvoyagemarker")).toEqual([]);
      await native.update();
      await expect(native.embed()).rejects.toMatchObject({
        code: "IDENTITY_MISMATCH",
      });
      expect(fixture.requests).toHaveLength(requestsBefore);
      expect((await native.embed({ force: true })).errors).toBe(0);
      expect(
        (await native.getStatus()).diagnostics?.embedding.build.state,
      ).toBe("ready");
      expect(
        (await native.getStatus()).diagnostics?.embedding.identity.compatible,
      ).toBe(true);
      expect(await native.searchVector("legacyvoyagemarker")).not.toHaveLength(
        0,
      );
      const requestsAfter = fixture.requests.length;
      expect((await native.embed()).docsProcessed).toBe(0);
      expect(fixture.requests).toHaveLength(requestsAfter);
    } finally {
      await native.close();
    }
    reopenedStores.length = 0;
    const discovery = reopen(true);
    try {
      expect(await discovery.search(query)).not.toHaveLength(0);
      expect(discovery.getStatus("main")).toBe("ready");
      expect(reopenedStores.length).toBeGreaterThan(0);
      for (const store of reopenedStores) {
        expect((await store.getStatus()).diagnostics?.embedding).toMatchObject({
          provider: { id: "voyageai" },
          identity: { compatible: true },
          build: { state: "ready" },
        });
        expect(await store.searchVector("legacyvoyagemarker")).not.toHaveLength(
          0,
        );
      }
    } finally {
      await discovery.close();
    }
  }, 30_000);
});

describe("incremental vector reuse and reload drain", () => {
  it("reuses unchanged vectors across 5 agents when 1 shared skill changes, isolates per-agent visibility, and survives corrupt seed fallback", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "skill-harness-incremental-5agents-"),
    );
    roots.push(root);
    const fixture = await createEmbeddingFixture();

    const sharedSkills = await Promise.all([
      createSkill({
        name: "shared-alpha",
        description: "Alpha shared workflow",
        body: "Alpha shared workflow details.",
      }),
      createSkill({
        name: "shared-beta",
        description: "Beta shared workflow",
        body: "Beta shared workflow details.",
      }),
      createSkill({
        name: "shared-gamma",
        description: "Gamma shared workflow",
        body: "Gamma shared workflow details.",
      }),
    ]);
    const agentIds = ["main", "restricted", "explore", "gate", "librarian"];
    const uniqueSkills = await Promise.all(
      agentIds.map((id) =>
        createSkill({
          name: `private-${id}`,
          description: `Private workflow for ${id}`,
          body: `Exclusive private token ${id}onlymarker.`,
        }),
      ),
    );

    let apiKey = "phase-1-key";
    const config = (): ResolvedQmdConfig => ({
      timeoutMs: 10_000,
      embedding: {
        baseUrl: fixture.baseUrl,
        model: "text-embedding-3-small",
        apiKey,
        dimension: 32,
      },
      expansion: {
        baseUrl: fixture.baseUrl,
        model: "gpt-4o-mini",
        apiKey,
      },
    });

    const waitUntil = async (
      predicate: () => boolean | Promise<boolean>,
      label: string,
      timeoutMs = 20_000,
    ) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await predicate()) return;
        await scheduler.wait(25);
      }
      throw new Error(`Timed out waiting for ${label}`);
    };

    const index = createSkillQmdIndex({
      dataRoot: root,
      config,
    });
    try {
      for (const [i, agentId] of agentIds.entries()) {
        index.schedule(agentId, {
          skills: [...sharedSkills, uniqueSkills[i]!],
          sourceRoots: [path.dirname(sharedSkills[0]!.location)],
        });
      }
      await waitUntil(
        () => agentIds.every((id) => index.getStatus(id) === "ready"),
        "initial 5-agent build",
      );
      await waitUntil(async () => {
        const mappingsDir = path.join(root, "qmd", "skills", "agents");
        const files = await readdir(mappingsDir).catch(() => []);
        if (files.length < agentIds.length) return false;
        for (const id of agentIds) {
          const mapping = JSON.parse(
            await readFile(path.join(mappingsDir, `${id}.json`), "utf8"),
          ) as { fingerprint: string };
          const snap = readSnapshotMetadata(
            path.join(root, "qmd", "skills", "indexes", mapping.fingerprint),
          );
          if (!snap?.ready) return false;
        }
        return true;
      }, "initial snapshots ready");

      // Rotate API key so QMD's process-local embedding cache cannot hide misses.
      apiKey = "phase-2-distinct-key";
      fixture.inputs.length = 0;
      fixture.requests.length = 0;

      // Add 1 new shared skill across all 5 agents -> triggers 5 new fingerprints.
      const addedSkill = await createSkill({
        name: "shared-delta",
        description: "Delta newly added skill",
        body: "Delta unique body content.",
      });
      for (const [i, agentId] of agentIds.entries()) {
        index.schedule(agentId, {
          skills: [...sharedSkills, addedSkill, uniqueSkills[i]!],
          sourceRoots: [path.dirname(sharedSkills[0]!.location)],
        });
      }
      await waitUntil(async () => {
        for (const id of agentIds) {
          const mapping = JSON.parse(
            await readFile(
              path.join(root, "qmd", "skills", "agents", `${id}.json`),
              "utf8",
            ),
          ) as { fingerprint: string; allowedSkillNames: string[] };
          if (!mapping.allowedSkillNames.includes("shared-delta")) return false;
          const snap = readSnapshotMetadata(
            path.join(root, "qmd", "skills", "indexes", mapping.fingerprint),
          );
          if (!snap?.ready) return false;
        }
        return true;
      }, "incremental 5-agent rebuild");

      // ONLY shared-delta (meta + body) should have been sent to remote embed API.
      const embeddedTexts = fixture.inputs.flat();
      expect(embeddedTexts.length).toBeGreaterThan(0);
      expect(
        embeddedTexts.every(
          (text) =>
            text.includes("shared-delta") ||
            text.includes("Delta newly added") ||
            text.includes("Delta unique body"),
        ),
      ).toBe(true);
      expect(
        embeddedTexts.some((text) => text.includes("Alpha shared workflow")),
      ).toBe(false);
      expect(embeddedTexts.some((text) => text.includes("onlymarker"))).toBe(
        false,
      );

      // Strict per-agent isolation: librarian must NOT retrieve main's private skill.
      const libMapping = JSON.parse(
        await readFile(
          path.join(root, "qmd", "skills", "agents", "librarian.json"),
          "utf8",
        ),
      ) as { fingerprint: string };
      const libStore = await createStore({
        dbPath: path.join(
          root,
          "qmd",
          "skills",
          "indexes",
          libMapping.fingerprint,
          "skill-search.sqlite",
        ),
        readOnly: true,
        config: {
          models: {
            embed_api_url: fixture.baseUrl,
            embed_api_model: "text-embedding-3-small",
            embed_api_key: apiKey,
            embed_dimension: 32,
          },
        },
      });
      try {
        const hits = await libStore.searchVector("mainonlymarker");
        expect(
          hits.every((hit) => !hit.filepath.includes("private-main")),
        ).toBe(true);
        const ownHits = await libStore.searchVector("Delta unique body");
        expect(
          ownHits.some((hit) => hit.filepath.includes("shared-delta")),
        ).toBe(true);
      } finally {
        await libStore.close();
      }

      // Corrupt every existing index DB on disk, then trigger a new catalog for main.
      // Rebuild must safely fall back to full embedding without failing.
      const indexesDir = path.join(root, "qmd", "skills", "indexes");
      for (const entry of await readdir(indexesDir)) {
        if (!/^[a-f0-9]{64}$/u.test(entry)) continue;
        await writeFile(
          path.join(indexesDir, entry, "skill-search.sqlite"),
          "corrupted sqlite bytes",
          "utf8",
        );
      }
      apiKey = "phase-3-corrupt-fallback-key";
      fixture.inputs.length = 0;
      const fallbackSkill = await createSkill({
        name: "shared-epsilon",
        description: "Epsilon fallback skill",
        body: "Epsilon fallback content.",
      });
      index.schedule("main", {
        skills: [sharedSkills[0]!, fallbackSkill, uniqueSkills[0]!],
        sourceRoots: [path.dirname(sharedSkills[0]!.location)],
      });
      await waitUntil(async () => {
        const mapping = JSON.parse(
          await readFile(
            path.join(root, "qmd", "skills", "agents", "main.json"),
            "utf8",
          ),
        ) as { fingerprint: string; allowedSkillNames: string[] };
        if (!mapping.allowedSkillNames.includes("shared-epsilon")) return false;
        const snap = readSnapshotMetadata(
          path.join(root, "qmd", "skills", "indexes", mapping.fingerprint),
        );
        return snap?.ready === true;
      }, "corrupt seed fallback rebuild");
      // All 3 skills (6 docs) were embedded cleanly via full fallback.
      expect(fixture.inputs.flat().length).toBeGreaterThanOrEqual(6);
    } finally {
      await index.close();
    }
  }, 45_000);

  it("preserves already-embedded vectors on retry after partial EMBEDDING_INCOMPLETE", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "skill-harness-partial-resume-"),
    );
    roots.push(root);

    // 17 skills = 34 docs -> QMD embeds batch 1 (32 docs) then batch 2 (2 docs).
    const skills = await Promise.all(
      Array.from({ length: 17 }, (_, i) =>
        createSkill({
          name: `resume-skill-${i}`,
          description: `Resume skill ${i}`,
          body: `Resume workflow body number ${i}.`,
        }),
      ),
    );

    let failAfterFirstBatch = true;
    let batchesSucceeded = 0;
    const resumedInputs: string[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.method !== "POST" || req.url !== "/v1/embeddings") {
          res.writeHead(404).end();
          return;
        }
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          input: string[];
          model: string;
          dimensions?: number;
        };
        const batch = Array.isArray(parsed.input) ? parsed.input : [];
        if (failAfterFirstBatch && batchesSucceeded >= 1) {
          // Non-retryable 400 makes batch 2 fail fast while batch 1 stays committed.
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ error: { message: "simulated partial failure" } }),
          );
          return;
        }
        if (!failAfterFirstBatch) {
          resumedInputs.push(...batch);
        }
        batchesSucceeded += 1;
        const dim = parsed.dimensions ?? 32;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            model: parsed.model,
            data: batch.map((text, index) => ({
              object: "embedding",
              index,
              embedding: Array.from(
                { length: dim },
                (_, offset) => ((text.length + offset + 1) % 97) / 97,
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

    const scheduledTimers: Array<{ callback: () => void; delayMs: number }> =
      [];
    let now = 10_000;
    const config: ResolvedQmdConfig = {
      timeoutMs: 10_000,
      embedding: {
        baseUrl,
        model: "text-embedding-3-small",
        apiKey: "resume-key-1",
        dimension: 32,
      },
      expansion: {
        baseUrl,
        model: "gpt-4o-mini",
        apiKey: "resume-key-1",
      },
    };
    let activeCalls = 0;
    const runInBackgroundContext = <T>(run: () => T): T => {
      activeCalls += 1;
      const res = run();
      if (res && typeof (res as PromiseLike<unknown>).then === "function") {
        return Promise.resolve(res).finally(() => {
          activeCalls -= 1;
        }) as T;
      }
      activeCalls -= 1;
      return res;
    };

    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => config,
      runInBackgroundContext,
      nowMs: () => now,
      setTimer: (callback, delayMs) => {
        const entry = { callback, delayMs };
        scheduledTimers.push(entry);
        return entry;
      },
      clearTimer: (timer) => {
        const i = scheduledTimers.indexOf(
          timer as { callback: () => void; delayMs: number },
        );
        if (i >= 0) scheduledTimers.splice(i, 1);
      },
    });
    const waitUntil = async (
      predicate: () => boolean | Promise<boolean>,
      label: string,
      timeoutMs = 20_000,
    ) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await predicate()) return;
        await scheduler.wait(25);
      }
      throw new Error(`Timed out waiting for ${label}`);
    };
    try {
      index.schedule("main", {
        skills,
        sourceRoots: [path.dirname(skills[0]!.location)],
      });
      await waitUntil(
        () => activeCalls === 0 && scheduledTimers.length === 1,
        "partial embed handoff to retryTimer",
      );
      expect(batchesSucceeded).toBe(1);

      // Clear failures and rotate API key so process-local cache cannot hide misses.
      failAfterFirstBatch = false;
      config.embedding.apiKey = "resume-key-2";

      now += scheduledTimers[0]!.delayMs;
      const retry = scheduledTimers.shift()!;
      retry.callback();

      await waitUntil(async () => {
        const mapping = JSON.parse(
          await readFile(
            path.join(root, "qmd", "skills", "agents", "main.json"),
            "utf8",
          ),
        ) as { fingerprint: string };
        const snap = readSnapshotMetadata(
          path.join(root, "qmd", "skills", "indexes", mapping.fingerprint),
        );
        return activeCalls === 0 && snap?.ready === true;
      }, "resumed embed completion");

      // Only the 2 unembedded docs from batch 2 should have been sent (NOT all 34).
      expect(resumedInputs.length).toBeGreaterThan(0);
      expect(resumedInputs.length).toBeLessThanOrEqual(2);
    } finally {
      await index.close();
    }
  }, 30_000);

  it("resumes embed-only without re-running lexical worker or rotating lexicalGeneration on retry after endpoint rotation", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "skill-harness-rotate-resume-"),
    );
    roots.push(root);

    // 17 skills = 34 docs so batch 1 (32 docs) succeeds and batch 2 (2 docs) can fail.
    const skills = await Promise.all(
      Array.from({ length: 17 }, (_, i) =>
        createSkill({
          name: `rot-skill-${i}`,
          description: `Rotate skill ${i}`,
          body: `Rotate workflow body ${i}.`,
        }),
      ),
    );

    const provider1 = await createEmbeddingFixture();

    // Provider 2 fails batch 2 on first pass, then succeeds on retry.
    let p2FailAfterFirstBatch = true;
    let p2BatchesSucceeded = 0;
    const p2Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.method !== "POST" || req.url !== "/v1/embeddings") {
          res.writeHead(404).end();
          return;
        }
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          input: string[];
          model: string;
          dimensions?: number;
        };
        const batch = Array.isArray(parsed.input) ? parsed.input : [];
        if (p2FailAfterFirstBatch && p2BatchesSucceeded >= 1) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ error: { message: "provider2 partial failure" } }),
          );
          return;
        }
        p2BatchesSucceeded += 1;
        const dim = parsed.dimensions ?? 32;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            model: parsed.model,
            data: batch.map((text, index) => ({
              object: "embedding",
              index,
              embedding: Array.from(
                { length: dim },
                (_, offset) => ((text.length + offset + 1) % 97) / 97,
              ),
            })),
            usage: { prompt_tokens: 10, total_tokens: 10 },
          }),
        );
      });
    });
    servers.push(p2Server);
    await new Promise<void>((resolve, reject) => {
      p2Server.once("error", reject);
      p2Server.listen(0, "127.0.0.1", () => resolve());
    });
    const p2Addr = p2Server.address();
    if (!p2Addr || typeof p2Addr === "string")
      throw new Error("missing p2 address");
    const p2BaseUrl = `http://127.0.0.1:${p2Addr.port}/v1`;

    const scheduledTimers: Array<{ callback: () => void; delayMs: number }> =
      [];
    let now = 10_000;
    let activeBaseUrl = provider1.baseUrl;
    const getConfig = (): ResolvedQmdConfig => ({
      timeoutMs: 10_000,
      embedding: {
        baseUrl: activeBaseUrl,
        model: "text-embedding-3-small",
        apiKey: "rotate-key",
        dimension: 32,
      },
      expansion: {
        baseUrl: activeBaseUrl,
        model: "gpt-4o-mini",
        apiKey: "rotate-key",
      },
    });

    const workerSpy = vi.mocked(updateIndexInWorker);
    workerSpy.mockClear();

    let activeCalls = 0;
    const runInBackgroundContext = <T>(run: () => T): T => {
      activeCalls += 1;
      const res = run();
      if (res && typeof (res as PromiseLike<unknown>).then === "function") {
        return Promise.resolve(res).finally(() => {
          activeCalls -= 1;
        }) as T;
      }
      activeCalls -= 1;
      return res;
    };

    const index = createSkillQmdIndex({
      dataRoot: root,
      config: getConfig,
      runInBackgroundContext,
      nowMs: () => now,
      setTimer: (callback, delayMs) => {
        const entry = { callback, delayMs };
        scheduledTimers.push(entry);
        return entry;
      },
      clearTimer: (timer) => {
        const i = scheduledTimers.indexOf(
          timer as { callback: () => void; delayMs: number },
        );
        if (i >= 0) scheduledTimers.splice(i, 1);
      },
    });
    const waitUntilLocal = async (
      predicate: () => boolean | Promise<boolean>,
      label: string,
      timeoutMs = 20_000,
    ) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await predicate()) return;
        await scheduler.wait(25);
      }
      throw new Error(`Timed out waiting for ${label}`);
    };

    try {
      // Phase 1: Establish ready index on provider 1.
      index.schedule("main", {
        skills,
        sourceRoots: [path.dirname(skills[0]!.location)],
      });
      let indexDir = "";
      await waitUntilLocal(async () => {
        try {
          const mapping = JSON.parse(
            await readFile(
              path.join(root, "qmd", "skills", "agents", "main.json"),
              "utf8",
            ),
          ) as { fingerprint: string };
          indexDir = path.join(
            root,
            "qmd",
            "skills",
            "indexes",
            mapping.fingerprint,
          );
          return (
            activeCalls === 0 && readSnapshotMetadata(indexDir)?.ready === true
          );
        } catch {
          return false;
        }
      }, "phase 1 ready on provider 1");
      const workerCallsAfterPhase1 = workerSpy.mock.calls.length;
      expect(workerCallsAfterPhase1).toBe(1);

      // Phase 2: Rotate endpoint to provider 2 (same fingerprint). Pass 1 runs
      // lexical worker once, publishes lexicalReady=true with generation G2,
      // then fails partially on embed -> arms retryTimer.
      activeBaseUrl = p2BaseUrl;
      index.schedule("main", {
        skills,
        sourceRoots: [path.dirname(skills[0]!.location)],
      });
      await waitUntilLocal(
        () => activeCalls === 0 && scheduledTimers.length === 1,
        "phase 2 partial embed handoff on provider 2",
      );
      const workerCallsAfterRotatePass1 = workerSpy.mock.calls.length;
      expect(workerCallsAfterRotatePass1).toBe(workerCallsAfterPhase1 + 1);
      const pendingMeta = readSnapshotMetadata(indexDir);
      expect(pendingMeta?.lexicalReady).toBe(true);
      expect(pendingMeta?.ready).toBe(false);
      const generationG2 = pendingMeta?.lexicalGeneration;
      expect(generationG2).toBeTruthy();

      // Phase 3: Retry on provider 2 must take embedOnlyResume (no extra
      // updateIndexInWorker call and identical lexicalGeneration G2).
      p2FailAfterFirstBatch = false;
      now += scheduledTimers[0]!.delayMs;
      const retry = scheduledTimers.shift()!;
      retry.callback();
      await waitUntilLocal(
        () =>
          activeCalls === 0 && readSnapshotMetadata(indexDir)?.ready === true,
        "phase 3 retry completion on provider 2",
      );
      expect(workerSpy.mock.calls.length).toBe(workerCallsAfterRotatePass1);
      expect(readSnapshotMetadata(indexDir)?.lexicalGeneration).toBe(
        generationG2,
      );
    } finally {
      await index.close();
    }
  }, 30_000);

  it("drains cleanly for hot-reload during incremental rebuild and aborts in-flight embed on close", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skill-harness-drain-"));
    roots.push(root);
    const fixture = await createEmbeddingFixture();
    const skillA = await createSkill({
      name: "drain-alpha",
      description: "Drain alpha",
      body: "Drain alpha body",
    });
    const skillB = await createSkill({
      name: "drain-beta",
      description: "Drain beta",
      body: "Drain beta body",
    });

    // Track active background calls matching OpenClaw's waitForIdle drain contract.
    let activeCalls = 0;
    let peakCalls = 0;
    const waiters = new Set<() => void>();
    const runInBackgroundContext = <T>(run: () => T): T => {
      activeCalls += 1;
      if (activeCalls > peakCalls) peakCalls = activeCalls;
      const release = () => {
        activeCalls -= 1;
        if (activeCalls === 0) {
          for (const wake of waiters) wake();
        }
      };
      try {
        const result = run();
        if (
          result &&
          typeof (result as PromiseLike<unknown>).then === "function"
        ) {
          return Promise.resolve(result).finally(release) as T;
        }
        release();
        return result;
      } catch (error) {
        release();
        throw error;
      }
    };
    const waitForIdle = (budgetMs: number) =>
      new Promise<void>((resolve, reject) => {
        if (activeCalls === 0) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          waiters.delete(onIdle);
          reject(
            new Error(`Plugin still has active calls after ${budgetMs}ms`),
          );
        }, budgetMs);
        const onIdle = () => {
          clearTimeout(timer);
          waiters.delete(onIdle);
          resolve();
        };
        waiters.add(onIdle);
      });

    const config: ResolvedQmdConfig = {
      timeoutMs: 10_000,
      embedding: {
        baseUrl: fixture.baseUrl,
        model: "text-embedding-3-small",
        apiKey: "drain-key-1",
        dimension: 32,
      },
      expansion: {
        baseUrl: fixture.baseUrl,
        model: "gpt-4o-mini",
        apiKey: "drain-key-1",
      },
    };
    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => config,
      runInBackgroundContext,
    });
    try {
      index.schedule("main", {
        skills: [skillA],
        sourceRoots: [path.dirname(skillA.location)],
      });
      await waitForIdle(10_000);

      // Trigger incremental rebuild + repeated ticks and verify hot-reload drain succeeds promptly.
      config.embedding.apiKey = "drain-key-2";
      peakCalls = 0;
      index.schedule("main", {
        skills: [skillA, skillB],
        sourceRoots: [path.dirname(skillA.location)],
      });
      index.schedule("main", {
        skills: [skillA, skillB],
        sourceRoots: [path.dirname(skillA.location)],
      });
      index.schedule("main", {
        skills: [skillA, skillB],
        sourceRoots: [path.dirname(skillA.location)],
      });
      await waitForIdle(10_000);
      expect(activeCalls).toBe(0);
    } finally {
      await index.close();
    }

    // Verify stopAdmission/close aborts a hanging remote embed request promptly.
    let hangingSocketClosed = false;
    let requestReceived!: () => void;
    const gotRequest = new Promise<void>((resolve) => {
      requestReceived = resolve;
    });
    const hangingServer = createServer((req, res) => {
      req.resume();
      requestReceived();
      res.on("close", () => {
        hangingSocketClosed = true;
      });
      // Intentionally never send headers/body until aborted.
    });
    servers.push(hangingServer);
    await new Promise<void>((resolve, reject) => {
      hangingServer.once("error", reject);
      hangingServer.listen(0, "127.0.0.1", () => resolve());
    });
    const hangAddr = hangingServer.address();
    if (!hangAddr || typeof hangAddr === "string")
      throw new Error("missing hang address");

    const hangRoot = await mkdtemp(path.join(tmpdir(), "skill-harness-hang-"));
    roots.push(hangRoot);
    const hangIndex = createSkillQmdIndex({
      dataRoot: hangRoot,
      config: () => ({
        timeoutMs: 30_000,
        embedding: {
          baseUrl: `http://127.0.0.1:${hangAddr.port}/v1`,
          model: "text-embedding-3-small",
          apiKey: "hang-key",
          dimension: 32,
        },
        expansion: {
          baseUrl: `http://127.0.0.1:${hangAddr.port}/v1`,
          model: "gpt-4o-mini",
          apiKey: "hang-key",
        },
      }),
    });
    hangIndex.schedule("main", {
      skills: [skillA],
      sourceRoots: [path.dirname(skillA.location)],
    });
    await gotRequest;
    const closeStart = Date.now();
    await hangIndex.close();
    const closeElapsed = Date.now() - closeStart;
    expect(closeElapsed).toBeLessThan(5_000);
    const socketDeadline = Date.now() + 2_000;
    while (!hangingSocketClosed && Date.now() < socketDeadline) {
      await scheduler.wait(10);
    }
    expect(hangingSocketClosed).toBe(true);
  }, 30_000);
});
