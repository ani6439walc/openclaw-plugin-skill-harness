import { createHash } from "node:crypto";
import path from "node:path";
import { createStore, type QMDStore } from "@wei840222/qmd";
import type { DatabaseSync } from "node:sqlite";

const VEC_TABLE = "vectors_by_collection";
const LEGACY_VEC_TABLE = "vectors_vec";
const VEC_ROWS_TABLE = "vector_rows";
const VEC_COLLECTION_IDS_TABLE = "vector_collection_ids";
const SEED_BATCH_DOCS = 256;

interface EmbeddingIndexStateRow {
  fingerprint: string;
  provider_id: string;
  model: string;
  dimension: number;
  remote: number;
  canonical_material: string;
  status: string;
  lease_owner: string | null;
  lease_expires_at: number | null;
}

interface PendingTargetDoc {
  collections: Set<string>;
  /** Effective title of MIN(path) for this hash — matches QMD's embed input title. */
  title: string;
}

interface SeedChunk {
  seq: number;
  pos: number;
  totalChunks: number;
  embeddedAt: string;
  embedding: Uint8Array;
}

export interface VectorSeedResult {
  seededDocs: number;
  seededChunks: number;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) !== undefined
  );
}

function readPartitionedVecDimension(db: DatabaseSync): number | null {
  const rows = db
    .prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN (?, ?)",
    )
    .all(LEGACY_VEC_TABLE, VEC_TABLE) as Array<{
    name?: unknown;
    sql?: unknown;
  }>;
  if (rows.some((row) => row.name === LEGACY_VEC_TABLE)) return null;
  const partitioned = rows.find((row) => row.name === VEC_TABLE);
  if (!partitioned || typeof partitioned.sql !== "string") return null;
  const match = /float\[(\d+)\]/.exec(partitioned.sql);
  if (!match?.[1]) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function readEmbeddingStateRow(
  db: DatabaseSync,
): EmbeddingIndexStateRow | undefined {
  if (!tableExists(db, "embedding_index_state")) return undefined;
  const row = db
    .prepare(
      `SELECT fingerprint, provider_id, model, dimension, remote, canonical_material,
              status, lease_owner, lease_expires_at
       FROM embedding_index_state
       WHERE singleton = 1`,
    )
    .get() as Record<string, unknown> | undefined;
  if (!row) return undefined;
  if (
    typeof row.fingerprint !== "string" ||
    typeof row.provider_id !== "string" ||
    typeof row.model !== "string" ||
    typeof row.dimension !== "number" ||
    typeof row.remote !== "number" ||
    typeof row.canonical_material !== "string" ||
    typeof row.status !== "string"
  ) {
    return undefined;
  }
  return {
    fingerprint: row.fingerprint,
    provider_id: row.provider_id,
    model: row.model,
    dimension: row.dimension,
    remote: row.remote,
    canonical_material: row.canonical_material,
    status: row.status,
    lease_owner: typeof row.lease_owner === "string" ? row.lease_owner : null,
    lease_expires_at:
      typeof row.lease_expires_at === "number" ? row.lease_expires_at : null,
  };
}

function matchesProviderIdentity(
  row: EmbeddingIndexStateRow,
  expected: {
    providerId: string;
    model: string;
    dimension: number;
    remote: boolean;
    providerIdentityMaterial: string;
  },
): boolean {
  if (row.status === "incompatible") return false;
  if (row.provider_id !== expected.providerId) return false;
  if (row.model !== expected.model) return false;
  if (row.dimension !== expected.dimension) return false;
  if ((row.remote === 1) !== expected.remote) return false;
  if (!/^[0-9a-f]{64}$/.test(row.fingerprint)) return false;
  if (sha256(row.canonical_material) !== row.fingerprint) return false;
  try {
    const parsed = JSON.parse(row.canonical_material) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    const envelope = parsed as {
      provider_identity?: unknown;
      chunking?: unknown;
    };
    if (envelope.provider_identity !== expected.providerIdentityMaterial) {
      return false;
    }
    const chunking = envelope.chunking as { strategy?: unknown } | undefined;
    if (
      !chunking ||
      typeof chunking !== "object" ||
      chunking.strategy !== "regex"
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function ensureTargetEmbeddingStateSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS embedding_index_state (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      fingerprint TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      model TEXT NOT NULL,
      dimension INTEGER NOT NULL CHECK (dimension > 0),
      remote INTEGER NOT NULL CHECK (remote IN (0, 1)),
      canonical_material TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('building', 'ready', 'incompatible')),
      generation INTEGER NOT NULL CHECK (generation > 0),
      lease_owner TEXT,
      lease_expires_at INTEGER,
      updated_at INTEGER NOT NULL
    )
  `);
}

function collectPendingTargetDocs(
  targetDb: DatabaseSync,
  existingState: EmbeddingIndexStateRow | undefined,
): Map<string, PendingTargetDoc> {
  const pendingByHash = new Map<string, PendingTargetDoc>();
  // Order by path ASC so the first row seen per hash is MIN(path), whose
  // extractTitle(body, path) QMD uses as the embedding title in store.embed().
  const activeRows = targetDb
    .prepare(
      `SELECT hash, collection, path, title
       FROM documents
       WHERE active = 1
       ORDER BY hash ASC, path ASC`,
    )
    .all() as Array<{
    hash?: unknown;
    collection?: unknown;
    path?: unknown;
    title?: unknown;
  }>;
  for (const row of activeRows) {
    if (
      typeof row.hash !== "string" ||
      typeof row.collection !== "string" ||
      typeof row.title !== "string"
    ) {
      continue;
    }
    let entry = pendingByHash.get(row.hash);
    if (!entry) {
      entry = { collections: new Set<string>(), title: row.title };
      pendingByHash.set(row.hash, entry);
    }
    entry.collections.add(row.collection);
  }
  if (
    !existingState ||
    !tableExists(targetDb, "content_vectors") ||
    !tableExists(targetDb, VEC_ROWS_TABLE)
  ) {
    return pendingByHash;
  }
  // Exclude hashes that already have complete content_vectors + partition rows.
  const completeRows = targetDb
    .prepare(
      `SELECT cv.hash
       FROM content_vectors cv
       WHERE cv.model = ?
         AND cv.embed_fingerprint = ?
         AND EXISTS (
           SELECT 1 FROM ${VEC_ROWS_TABLE} vr
           WHERE vr.hash = cv.hash AND vr.seq = cv.seq
         )
       GROUP BY cv.hash
       HAVING MIN(cv.total_chunks) = MAX(cv.total_chunks)
          AND COUNT(*) = MAX(cv.total_chunks)
          AND MIN(cv.seq) = 0
          AND MAX(cv.seq) = MAX(cv.total_chunks) - 1`,
    )
    .all(existingState.model, existingState.fingerprint) as Array<{
    hash?: unknown;
  }>;
  for (const row of completeRows) {
    if (typeof row.hash === "string") {
      pendingByHash.delete(row.hash);
    }
  }
  return pendingByHash;
}

/**
 * Copies already-embedded vectors from compatible read-only source QMD stores
 * into a fresh or `building` `targetStore` strictly for active target documents
 * whose effective embedding input (content hash + extracted title) and provider
 * identity match. Reads each donor within a single read-only SQLite snapshot so
 * concurrent donor writes cannot mix metadata and vector bytes, and leaves
 * `embedding_index_state.status` at `'building'` until QMD's `store.embed()`
 * completes owner verification and promotes the index to `'ready'`.
 */
export async function seedVectorsFromSources(
  targetStore: QMDStore,
  sourceDbPaths: readonly string[],
): Promise<VectorSeedResult> {
  if (sourceDbPaths.length === 0) return { seededDocs: 0, seededChunks: 0 };
  const provider = targetStore.internal.embeddingProvider;
  if (
    !provider ||
    !provider.remote ||
    provider.dimension === null ||
    !Number.isInteger(provider.dimension) ||
    provider.dimension < 1
  ) {
    return { seededDocs: 0, seededChunks: 0 };
  }
  const dimension = provider.dimension;
  const expectedBytes = dimension * 4;
  let providerIdentityMaterial: string;
  try {
    providerIdentityMaterial = provider.canonicalIdentityMaterial();
  } catch {
    return { seededDocs: 0, seededChunks: 0 };
  }
  const expected = {
    providerId: provider.providerId,
    model: provider.model,
    dimension,
    remote: provider.remote,
    providerIdentityMaterial,
  };

  const targetDb = targetStore.internal.db;
  const targetDbResolved = path.resolve(targetStore.dbPath);

  // Never seed into an already-ready target (preserves building -> owner-verified
  // ready handoff) or into a target with an active build lease or mismatched identity.
  let targetState = readEmbeddingStateRow(targetDb);
  if (targetState) {
    if (targetState.status !== "building") {
      return { seededDocs: 0, seededChunks: 0 };
    }
    if (
      targetState.lease_owner &&
      targetState.lease_expires_at !== null &&
      targetState.lease_expires_at > Date.now()
    ) {
      return { seededDocs: 0, seededChunks: 0 };
    }
    if (!matchesProviderIdentity(targetState, expected)) {
      return { seededDocs: 0, seededChunks: 0 };
    }
  }
  if (tableExists(targetDb, LEGACY_VEC_TABLE)) {
    return { seededDocs: 0, seededChunks: 0 };
  }
  const targetVecDim = readPartitionedVecDimension(targetDb);
  if (targetVecDim !== null && targetVecDim !== dimension) {
    return { seededDocs: 0, seededChunks: 0 };
  }

  const pendingByHash = collectPendingTargetDocs(targetDb, targetState);
  if (pendingByHash.size === 0) return { seededDocs: 0, seededChunks: 0 };

  let targetInitialized =
    targetState !== undefined && targetVecDim === dimension;
  let seededDocs = 0;
  let seededChunks = 0;
  const collectionIds = new Map<string, number>();

  const allocateTargetCollectionId = (name: string): number => {
    const cached = collectionIds.get(name);
    if (cached !== undefined) return cached;
    targetDb
      .prepare(
        `INSERT OR IGNORE INTO ${VEC_COLLECTION_IDS_TABLE} (name) VALUES (?)`,
      )
      .run(name);
    const row = targetDb
      .prepare(`SELECT id FROM ${VEC_COLLECTION_IDS_TABLE} WHERE name = ?`)
      .get(name) as { id?: unknown } | undefined;
    if (typeof row?.id !== "number") {
      throw new Error(`Could not allocate vector collection id for ${name}`);
    }
    collectionIds.set(name, row.id);
    return row.id;
  };

  const ensureTargetInitialized = (sourceState: EmbeddingIndexStateRow) => {
    if (targetInitialized) return;
    targetStore.internal.ensureVecTable(dimension);
    ensureTargetEmbeddingStateSchema(targetDb);
    if (!targetState) {
      targetDb
        .prepare(
          `INSERT INTO embedding_index_state(
            singleton, fingerprint, provider_id, model, dimension, remote,
            canonical_material, status, generation, lease_owner, lease_expires_at, updated_at
          ) VALUES (1, ?, ?, ?, ?, ?, ?, 'building', 1, NULL, NULL, ?)`,
        )
        .run(
          sourceState.fingerprint,
          sourceState.provider_id,
          sourceState.model,
          sourceState.dimension,
          sourceState.remote,
          sourceState.canonical_material,
          Date.now(),
        );
      targetState = {
        ...sourceState,
        status: "building",
        lease_owner: null,
        lease_expires_at: null,
      };
    }
    targetInitialized = true;
  };

  const writeBatch = (
    sourceState: EmbeddingIndexStateRow,
    batch: Array<{ hash: string; chunks: SeedChunk[] }>,
  ) => {
    if (batch.length === 0) return;
    ensureTargetInitialized(sourceState);
    const insertCv = targetDb.prepare(
      `INSERT OR REPLACE INTO content_vectors (hash, seq, pos, model, embed_fingerprint, total_chunks, embedded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const findExistingRow = targetDb.prepare(
      `SELECT id FROM ${VEC_ROWS_TABLE} WHERE hash = ? AND seq = ? AND collection_id = ?`,
    );
    const deleteVec = targetDb.prepare(
      `DELETE FROM ${VEC_TABLE} WHERE rowid = ?`,
    );
    const insertRow = targetDb.prepare(
      `INSERT INTO ${VEC_ROWS_TABLE} (hash, seq, collection_id) VALUES (?, ?, ?)`,
    );
    const insertVec = targetDb.prepare(
      `INSERT INTO ${VEC_TABLE} (rowid, collection_id, embedding) VALUES (?, ?, ?)`,
    );

    targetDb
      .transaction(() => {
        for (const item of batch) {
          const targetDoc = pendingByHash.get(item.hash);
          if (!targetDoc || targetDoc.collections.size === 0) continue;
          for (const chunk of item.chunks) {
            insertCv.run(
              item.hash,
              chunk.seq,
              chunk.pos,
              sourceState.model,
              sourceState.fingerprint,
              chunk.totalChunks,
              chunk.embeddedAt,
            );
            for (const collection of targetDoc.collections) {
              const collectionId = allocateTargetCollectionId(collection);
              const existing = findExistingRow.get(
                item.hash,
                chunk.seq,
                collectionId,
              ) as { id?: unknown } | undefined;
              let rowid: number;
              if (typeof existing?.id === "number") {
                deleteVec.run(BigInt(existing.id));
                rowid = existing.id;
              } else {
                rowid = Number(
                  insertRow.run(item.hash, chunk.seq, collectionId)
                    .lastInsertRowid,
                );
              }
              insertVec.run(
                BigInt(rowid),
                BigInt(collectionId),
                chunk.embedding,
              );
            }
          }
        }
      })
      .immediate();

    for (const item of batch) {
      pendingByHash.delete(item.hash);
      seededDocs += 1;
      seededChunks += item.chunks.length;
    }
  };

  for (const sourcePath of sourceDbPaths) {
    if (pendingByHash.size === 0) break;
    if (path.resolve(sourcePath) === targetDbResolved) continue;
    let sourceStore: QMDStore | undefined;
    try {
      sourceStore = await createStore({ dbPath: sourcePath, readOnly: true });
      const sourceDb = sourceStore.internal.db;
      // Hold one read-only SQLite transaction across all donor reads so
      // embedding identity, document titles, chunk metadata, row IDs, and
      // vector blobs come from a single consistent point-in-time snapshot.
      sourceDb.exec("BEGIN DEFERRED");
      try {
        const sourceState = readEmbeddingStateRow(sourceDb);
        if (!sourceState || !matchesProviderIdentity(sourceState, expected)) {
          continue;
        }
        if (
          targetState &&
          (sourceState.fingerprint !== targetState.fingerprint ||
            sourceState.canonical_material !== targetState.canonical_material)
        ) {
          continue;
        }
        if (readPartitionedVecDimension(sourceDb) !== dimension) {
          continue;
        }
        if (
          !tableExists(sourceDb, "documents") ||
          !tableExists(sourceDb, "content_vectors") ||
          !tableExists(sourceDb, VEC_ROWS_TABLE)
        ) {
          continue;
        }
        // Verify sqlite-vec can read the partitioned table before querying.
        sourceDb.prepare(`SELECT 1 FROM ${VEC_TABLE} LIMIT 0`).get();

        // Check every document row (active or inactive) for a hash in donor so
        // reuse only occurs when the donor's extracted title provably equals
        // the target's effective embedding title (protecting headingless files
        // whose embedding input prefixes the filename).
        const selectDonorTitles = sourceDb.prepare(
          `SELECT title, active FROM documents WHERE hash = ?`,
        );
        const selectCv = sourceDb.prepare(
          `SELECT hash, seq, pos, model, embed_fingerprint, total_chunks, embedded_at
           FROM content_vectors
           WHERE hash = ? AND model = ? AND embed_fingerprint = ?
           ORDER BY seq ASC`,
        );
        const selectRowId = sourceDb.prepare(
          `SELECT id FROM ${VEC_ROWS_TABLE} WHERE hash = ? AND seq = ? LIMIT 1`,
        );
        const selectVec = sourceDb.prepare(
          `SELECT embedding FROM ${VEC_TABLE} WHERE rowid = ?`,
        );

        let batch: Array<{ hash: string; chunks: SeedChunk[] }> = [];
        for (const [hash, targetDoc] of [...pendingByHash.entries()]) {
          const donorDocRows = selectDonorTitles.all(hash) as Array<{
            title?: unknown;
            active?: unknown;
          }>;
          if (donorDocRows.length === 0) continue;
          let hasActiveMatch = false;
          let titleConsistent = true;
          for (const donorDoc of donorDocRows) {
            if (donorDoc.title !== targetDoc.title) {
              titleConsistent = false;
              break;
            }
            if (donorDoc.active === 1) hasActiveMatch = true;
          }
          if (!hasActiveMatch || !titleConsistent) continue;

          const rows = selectCv.all(
            hash,
            sourceState.model,
            sourceState.fingerprint,
          ) as Array<Record<string, unknown>>;
          if (rows.length === 0) continue;
          const expectedTotal = rows[0]?.total_chunks;
          if (
            typeof expectedTotal !== "number" ||
            !Number.isInteger(expectedTotal) ||
            expectedTotal < 1 ||
            rows.length !== expectedTotal
          ) {
            continue;
          }
          const chunks: SeedChunk[] = [];
          let complete = true;
          for (let seq = 0; seq < expectedTotal; seq += 1) {
            const row = rows[seq];
            if (
              !row ||
              row.seq !== seq ||
              row.total_chunks !== expectedTotal ||
              typeof row.pos !== "number" ||
              typeof row.embedded_at !== "string"
            ) {
              complete = false;
              break;
            }
            const idRow = selectRowId.get(hash, seq) as
              { id?: unknown } | undefined;
            if (typeof idRow?.id !== "number") {
              complete = false;
              break;
            }
            const vecRow = selectVec.get(BigInt(idRow.id)) as
              { embedding?: unknown } | undefined;
            const embedding = vecRow?.embedding;
            if (
              !(embedding instanceof Uint8Array) ||
              embedding.byteLength !== expectedBytes
            ) {
              complete = false;
              break;
            }
            chunks.push({
              seq,
              pos: row.pos,
              totalChunks: expectedTotal,
              embeddedAt: row.embedded_at,
              // Copy into an owned Uint8Array before closing/reusing SQLite buffers.
              embedding: new Uint8Array(embedding),
            });
          }
          if (!complete) continue;
          batch.push({ hash, chunks });
          if (batch.length >= SEED_BATCH_DOCS) {
            writeBatch(sourceState, batch);
            batch = [];
          }
        }
        if (batch.length > 0) {
          writeBatch(sourceState, batch);
        }
      } finally {
        if (sourceDb.inTransaction) {
          try {
            sourceDb.exec("ROLLBACK");
          } catch {
            // Ignore rollback errors on read-only snapshot close.
          }
        }
      }
    } catch {
      // Corrupt, locked, missing, or incompatible source DBs fall back safely.
      continue;
    } finally {
      await sourceStore?.close().catch(() => undefined);
    }
  }

  return { seededDocs, seededChunks };
}
