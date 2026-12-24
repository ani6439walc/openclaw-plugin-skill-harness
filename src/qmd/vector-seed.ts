import { createHash } from "node:crypto";
import path from "node:path";
import { createStore, type QMDStore } from "@wei840222/qmd";
import type { DatabaseSync } from "node:sqlite";

const VEC_TABLE = "vectors_by_collection";
const LEGACY_VEC_TABLE = "vectors_vec";
const VEC_ROWS_TABLE = "vector_rows";
const VEC_COLLECTION_IDS_TABLE = "vector_collection_ids";
const PROVENANCE_TABLE = "skill_harness_vector_provenance";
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

interface ExpectedProviderIdentity {
  providerId: string;
  model: string;
  dimension: number;
  remote: boolean;
  providerIdentityMaterial: string;
}

interface PendingTargetDoc {
  collections: Set<string>;
  /** Exact title QMD's store.embed() computes from extractTitle(body, MIN(path)). */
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

export interface EmbeddingTitlePlan {
  force: boolean;
  plannedNewTitles: Map<string, string>;
  /**
   * Hashes that already held at least one reusable vector chunk before
   * `store.embed()` ran, keyed by `embed_fingerprint`. On non-force runs
   * (including endpoint-rollback resumes where QMD retains existing chunks
   * under the restored fingerprint), these hashes cannot be proven newly
   * embedded during the current run and must not receive new provenance.
   */
  preExistingHashesByFingerprint: Map<string, Set<string>>;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Matches pinned @wei840222/qmd@2026.11.10 extractTitle(content, filename) so
 * recorded provenance and target matching agree bit-for-bit with the title
 * QMD prepends to each chunk before embedding.
 */
function extractQmdEmbedTitle(content: string, docPath: string): string {
  const ext = docPath.slice(docPath.lastIndexOf(".")).toLowerCase();
  if (ext === ".md") {
    const match = content.match(/^##?\s+(.+)$/m);
    if (match) {
      const title = (match[1] ?? "").trim();
      if (title === "📝 Notes" || title === "Notes") {
        const nextMatch = content.match(/^##\s+(.+)$/m);
        if (nextMatch?.[1]) return nextMatch[1].trim();
      }
      if (title) return title;
    }
  } else if (ext === ".org") {
    const titleProp = content.match(/^#\+TITLE:\s*(.+)$/im);
    if (titleProp?.[1]) return titleProp[1].trim();
    const heading = content.match(/^\*+\s+(.+)$/m);
    if (heading?.[1]) return heading[1].trim();
  }
  return (
    docPath
      .replace(/\.[^.]+$/, "")
      .split("/")
      .pop() || docPath
  );
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) !== undefined
  );
}

function ensureProvenanceSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${PROVENANCE_TABLE} (
      hash TEXT NOT NULL,
      model TEXT NOT NULL,
      embed_fingerprint TEXT NOT NULL,
      title TEXT NOT NULL,
      PRIMARY KEY (hash, model, embed_fingerprint)
    )
  `);
}

function resolveExpectedProviderIdentity(
  store: QMDStore,
): ExpectedProviderIdentity | undefined {
  const provider = store.internal.embeddingProvider;
  if (
    !provider ||
    !provider.remote ||
    provider.dimension === null ||
    !Number.isInteger(provider.dimension) ||
    provider.dimension < 1
  ) {
    return undefined;
  }
  let providerIdentityMaterial: string;
  try {
    providerIdentityMaterial = provider.canonicalIdentityMaterial();
  } catch {
    return undefined;
  }
  return {
    providerId: provider.providerId,
    model: provider.model,
    dimension: provider.dimension,
    remote: provider.remote,
    providerIdentityMaterial,
  };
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
  expected: ExpectedProviderIdentity,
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

function collectCurrentEmbedTitles(db: DatabaseSync): Map<string, string> {
  const titles = new Map<string, string>();
  if (!tableExists(db, "documents") || !tableExists(db, "content")) {
    return titles;
  }
  const rows = db
    .prepare(
      `SELECT d.hash, MIN(d.path) AS path, c.doc AS body
       FROM documents d
       JOIN content c ON c.hash = d.hash
       WHERE d.active = 1
       GROUP BY d.hash`,
    )
    .all() as Array<{ hash?: unknown; path?: unknown; body?: unknown }>;
  for (const row of rows) {
    if (
      typeof row.hash !== "string" ||
      typeof row.path !== "string" ||
      typeof row.body !== "string" ||
      !row.body.trim()
    ) {
      continue;
    }
    titles.set(row.hash, extractQmdEmbedTitle(row.body, row.path));
  }
  return titles;
}

function collectPreExistingVectorHashes(
  db: DatabaseSync,
  model: string,
): Map<string, Set<string>> {
  const byFingerprint = new Map<string, Set<string>>();
  if (!tableExists(db, "content_vectors")) return byFingerprint;
  const hasVecRows = tableExists(db, VEC_ROWS_TABLE);
  const rows = (
    hasVecRows
      ? db
          .prepare(
            `SELECT DISTINCT cv.embed_fingerprint AS fp, cv.hash
             FROM content_vectors cv
             WHERE cv.model = ?
               AND EXISTS (
                 SELECT 1 FROM ${VEC_ROWS_TABLE} vr
                 WHERE vr.hash = cv.hash AND vr.seq = cv.seq
               )`,
          )
          .all(model)
      : db
          .prepare(
            `SELECT DISTINCT embed_fingerprint AS fp, hash
             FROM content_vectors
             WHERE model = ?`,
          )
          .all(model)
  ) as Array<{ fp?: unknown; hash?: unknown }>;
  for (const row of rows) {
    if (typeof row.fp !== "string" || typeof row.hash !== "string") continue;
    let hashes = byFingerprint.get(row.fp);
    if (!hashes) {
      hashes = new Set<string>();
      byFingerprint.set(row.fp, hashes);
    }
    hashes.add(row.hash);
  }
  return byFingerprint;
}

function collectCompleteVectorHashes(
  db: DatabaseSync,
  model: string,
  fingerprint: string,
): Set<string> {
  const complete = new Set<string>();
  if (
    !tableExists(db, "content_vectors") ||
    !tableExists(db, VEC_ROWS_TABLE) ||
    tableExists(db, LEGACY_VEC_TABLE)
  ) {
    return complete;
  }
  const rows = db
    .prepare(
      `SELECT cv.hash
       FROM content_vectors cv
       WHERE cv.model = ?
         AND cv.embed_fingerprint = ?
       GROUP BY cv.hash
       HAVING MIN(cv.total_chunks) = MAX(cv.total_chunks)
          AND MAX(cv.total_chunks) >= 1
          AND COUNT(*) = MAX(cv.total_chunks)
          AND MIN(cv.seq) = 0
          AND MAX(cv.seq) = MAX(cv.total_chunks) - 1
          AND SUM(
            CASE
              WHEN EXISTS (
                SELECT 1 FROM ${VEC_ROWS_TABLE} vr
                WHERE vr.hash = cv.hash AND vr.seq = cv.seq
              ) THEN 1
              ELSE 0
            END
          ) = MAX(cv.total_chunks)`,
    )
    .all(model, fingerprint) as Array<{ hash?: unknown }>;
  for (const row of rows) {
    if (typeof row.hash === "string") {
      complete.add(row.hash);
    }
  }
  return complete;
}

/**
 * Captures the exact title QMD's `store.embed()` will prepend to each newly
 * embedded document hash before `store.embed()` runs.
 * - For `force: true` rebuilds or mismatched/absent provider state, purges all
 *   existing provenance BEFORE `store.embed()` runs so overlapping donor reads,
 *   throws, or shutdown/admission-stop aborts can never observe stale titles
 *   alongside replacement chunks. For non-force mismatch resumes (such as an
 *   endpoint A -> B (aborted) -> A rollback where QMD retains existing chunks
 *   under the restored fingerprint), snapshots pre-existing reusable hashes by
 *   fingerprint so `recordEmbeddingTitleProvenance` never relabels retained
 *   chunks.
 * - For incremental embeds, purges orphaned provenance rows (hashes with zero
 *   remaining reusable `content_vectors` + `vector_rows` chunks or mismatched
 *   provider identity) BEFORE `store.embed()` runs so a reappearing or
 *   re-embedded hash under a new filename cannot inherit stale provenance, and
 *   invalidates any partially embedded hash whose `MIN(path)` title changed
 *   before completion.
 */
export function prepareEmbeddingTitleProvenance(
  store: QMDStore,
  options?: { force?: boolean },
): EmbeddingTitlePlan {
  const force = options?.force === true;
  const plannedNewTitles = new Map<string, string>();
  const preExistingHashesByFingerprint = new Map<string, Set<string>>();
  const expected = resolveExpectedProviderIdentity(store);
  if (!expected) {
    return { force, plannedNewTitles, preExistingHashesByFingerprint };
  }

  const db = store.internal.db;
  ensureProvenanceSchema(db);

  const currentTitles = collectCurrentEmbedTitles(db);
  const existingState = readEmbeddingStateRow(db);
  const matchingExisting =
    !force &&
    existingState &&
    matchesProviderIdentity(existingState, expected) &&
    tableExists(db, "content_vectors")
      ? existingState
      : undefined;

  if (!matchingExisting) {
    // Purge all prior provenance BEFORE destructive/forced rebuild or provider
    // rotation begins so concurrent donor reads and aborted runs fail closed.
    db.exec(`DELETE FROM ${PROVENANCE_TABLE}`);
    if (!force) {
      for (const [fp, hashes] of collectPreExistingVectorHashes(
        db,
        expected.model,
      )) {
        preExistingHashesByFingerprint.set(fp, hashes);
      }
    }
    for (const [hash, title] of currentTitles) {
      plannedNewTitles.set(hash, title);
    }
    return { force, plannedNewTitles, preExistingHashesByFingerprint };
  }

  const hasVecRows = tableExists(db, VEC_ROWS_TABLE);
  if (tableExists(db, LEGACY_VEC_TABLE)) {
    db.exec(`DELETE FROM ${PROVENANCE_TABLE}`);
    return { force, plannedNewTitles, preExistingHashesByFingerprint };
  }

  // Purge stale-provider and orphaned (zero reusable chunk) provenance rows
  // BEFORE store.embed() writes replacement chunks so reappearing or
  // vector-less hashes never keep a previous filename's title.
  db.transaction(() => {
    db.prepare(
      `DELETE FROM ${PROVENANCE_TABLE}
       WHERE model != ? OR embed_fingerprint != ?`,
    ).run(matchingExisting.model, matchingExisting.fingerprint);
    if (!hasVecRows) {
      db.exec(`DELETE FROM ${PROVENANCE_TABLE}`);
    } else {
      db.prepare(
        `DELETE FROM ${PROVENANCE_TABLE}
         WHERE model = ? AND embed_fingerprint = ?
           AND NOT EXISTS (
             SELECT 1 FROM content_vectors cv
             WHERE cv.hash = ${PROVENANCE_TABLE}.hash
               AND cv.model = ${PROVENANCE_TABLE}.model
               AND cv.embed_fingerprint = ${PROVENANCE_TABLE}.embed_fingerprint
               AND EXISTS (
                 SELECT 1 FROM ${VEC_ROWS_TABLE} vr
                 WHERE vr.hash = cv.hash AND vr.seq = cv.seq
               )
           )`,
      ).run(matchingExisting.model, matchingExisting.fingerprint);
    }
  }).immediate();

  if (currentTitles.size === 0) {
    return { force, plannedNewTitles, preExistingHashesByFingerprint };
  }

  if (!hasVecRows) {
    for (const [hash, title] of currentTitles) {
      plannedNewTitles.set(hash, title);
    }
    return { force, plannedNewTitles, preExistingHashesByFingerprint };
  }

  const existingCounts = new Map<
    string,
    {
      count: number;
      reusableCount: number;
      minTotal: number;
      maxTotal: number;
      minSeq: number;
      maxSeq: number;
    }
  >();
  const rows = db
    .prepare(
      `SELECT cv.hash,
              COUNT(*) AS cnt,
              SUM(
                CASE
                  WHEN EXISTS (
                    SELECT 1 FROM ${VEC_ROWS_TABLE} vr
                    WHERE vr.hash = cv.hash AND vr.seq = cv.seq
                  ) THEN 1
                  ELSE 0
                END
              ) AS reusable_cnt,
              MIN(cv.total_chunks) AS min_total,
              MAX(cv.total_chunks) AS max_total,
              MIN(cv.seq) AS min_seq,
              MAX(cv.seq) AS max_seq
       FROM content_vectors cv
       WHERE cv.model = ? AND cv.embed_fingerprint = ?
       GROUP BY cv.hash`,
    )
    .all(matchingExisting.model, matchingExisting.fingerprint) as Array<{
    hash?: unknown;
    cnt?: unknown;
    reusable_cnt?: unknown;
    min_total?: unknown;
    max_total?: unknown;
    min_seq?: unknown;
    max_seq?: unknown;
  }>;
  const existingMatchingHashes = new Set<string>();
  for (const row of rows) {
    if (
      typeof row.hash === "string" &&
      typeof row.cnt === "number" &&
      typeof row.reusable_cnt === "number" &&
      typeof row.min_total === "number" &&
      typeof row.max_total === "number" &&
      typeof row.min_seq === "number" &&
      typeof row.max_seq === "number"
    ) {
      existingCounts.set(row.hash, {
        count: row.cnt,
        reusableCount: row.reusable_cnt,
        minTotal: row.min_total,
        maxTotal: row.max_total,
        minSeq: row.min_seq,
        maxSeq: row.max_seq,
      });
      if (row.reusable_cnt > 0) {
        existingMatchingHashes.add(row.hash);
      }
    }
  }
  if (existingMatchingHashes.size > 0) {
    preExistingHashesByFingerprint.set(
      matchingExisting.fingerprint,
      existingMatchingHashes,
    );
  }

  const selectProv = db.prepare(
    `SELECT title FROM ${PROVENANCE_TABLE}
     WHERE hash = ? AND model = ? AND embed_fingerprint = ?`,
  );
  const deleteProv = db.prepare(
    `DELETE FROM ${PROVENANCE_TABLE}
     WHERE hash = ? AND model = ? AND embed_fingerprint = ?`,
  );

  for (const [hash, title] of currentTitles) {
    const existing = existingCounts.get(hash);
    if (!existing || existing.reusableCount === 0) {
      plannedNewTitles.set(hash, title);
      continue;
    }
    const isComplete =
      existing.minTotal === existing.maxTotal &&
      existing.maxTotal >= 1 &&
      existing.count === existing.maxTotal &&
      existing.reusableCount === existing.maxTotal &&
      existing.minSeq === 0 &&
      existing.maxSeq === existing.maxTotal - 1;
    if (!isComplete) {
      // Partial chunks exist; if MIN(path) title changed before remaining
      // chunks are embedded, invalidate provenance to prevent mixed-title reuse.
      const prev = selectProv.get(
        hash,
        matchingExisting.model,
        matchingExisting.fingerprint,
      ) as { title?: unknown } | undefined;
      if (prev && prev.title !== title) {
        deleteProv.run(
          hash,
          matchingExisting.model,
          matchingExisting.fingerprint,
        );
      }
    }
  }

  return { force, plannedNewTitles, preExistingHashesByFingerprint };
}

/**
 * Records immutable `(hash, model, embed_fingerprint) -> title` provenance
 * strictly for planned hashes proven newly embedded and complete
 * (`content_vectors` + `vector_rows` for all `0..total_chunks - 1`) under the
 * active provider identity during this run. On non-force runs, excludes any
 * hash that already held reusable vector chunks under the active fingerprint
 * before `store.embed()` ran so retained chunks on endpoint rollbacks are
 * never relabeled. Safe to run in `finally` after partial `store.embed()`
 * failures; skips recording if `embedding_index_state` does not match the
 * current provider. For `force: true` rebuilds, clears provenance fail-closed
 * if `store.embed()` threw before returning.
 */
export function recordEmbeddingTitleProvenance(
  store: QMDStore,
  plan: EmbeddingTitlePlan,
  options?: { threw?: boolean },
): void {
  const expected = resolveExpectedProviderIdentity(store);
  if (!expected) return;
  const db = store.internal.db;
  if (plan.force && options?.threw) {
    if (tableExists(db, PROVENANCE_TABLE)) {
      db.exec(`DELETE FROM ${PROVENANCE_TABLE}`);
    }
    return;
  }
  const currentState = readEmbeddingStateRow(db);
  if (!currentState || !matchesProviderIdentity(currentState, expected)) {
    return;
  }
  if (
    !tableExists(db, "content_vectors") ||
    !tableExists(db, VEC_ROWS_TABLE) ||
    tableExists(db, LEGACY_VEC_TABLE)
  ) {
    return;
  }

  ensureProvenanceSchema(db);
  const preExistingForCurrent = plan.force
    ? undefined
    : plan.preExistingHashesByFingerprint.get(currentState.fingerprint);
  const insertProv = db.prepare(
    `INSERT OR REPLACE INTO ${PROVENANCE_TABLE} (hash, model, embed_fingerprint, title)
     VALUES (?, ?, ?, ?)`,
  );
  const purgeAll = db.prepare(`DELETE FROM ${PROVENANCE_TABLE}`);
  const purgeStale = db.prepare(
    `DELETE FROM ${PROVENANCE_TABLE}
     WHERE model != ? OR embed_fingerprint != ?`,
  );

  db.transaction(() => {
    if (plan.force) {
      purgeAll.run();
    } else {
      purgeStale.run(currentState.model, currentState.fingerprint);
    }
    if (plan.plannedNewTitles.size === 0) return;
    const completeHashes = collectCompleteVectorHashes(
      db,
      currentState.model,
      currentState.fingerprint,
    );
    for (const [hash, title] of plan.plannedNewTitles) {
      if (preExistingForCurrent?.has(hash)) continue;
      if (completeHashes.has(hash)) {
        insertProv.run(
          hash,
          currentState.model,
          currentState.fingerprint,
          title,
        );
      }
    }
  }).immediate();
}

function collectPendingTargetDocs(
  targetDb: DatabaseSync,
  existingState: EmbeddingIndexStateRow | undefined,
): Map<string, PendingTargetDoc> {
  const pendingByHash = new Map<string, PendingTargetDoc>();
  const titlesByHash = collectCurrentEmbedTitles(targetDb);
  if (titlesByHash.size === 0) return pendingByHash;

  const activeRows = targetDb
    .prepare(
      `SELECT hash, collection
       FROM documents
       WHERE active = 1`,
    )
    .all() as Array<{
    hash?: unknown;
    collection?: unknown;
  }>;
  for (const row of activeRows) {
    if (typeof row.hash !== "string" || typeof row.collection !== "string") {
      continue;
    }
    const title = titlesByHash.get(row.hash);
    if (title === undefined) continue;
    let entry = pendingByHash.get(row.hash);
    if (!entry) {
      entry = { collections: new Set<string>(), title };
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
 * whose provider identity and recorded embed-time title provenance
 * (`skill_harness_vector_provenance`) match the target's effective
 * `extractTitle(body, MIN(path))`. Donor databases without recorded provenance
 * for a hash are declined so historical in-place edits can never propagate a
 * vector embedded under a different title. Reads each donor within a single
 * read-only SQLite snapshot (`BEGIN DEFERRED`), propagates provenance into the
 * target DB, and leaves `embedding_index_state.status` at `'building'` until
 * QMD's `store.embed()` completes owner verification and promotes to `'ready'`.
 */
export async function seedVectorsFromSources(
  targetStore: QMDStore,
  sourceDbPaths: readonly string[],
): Promise<VectorSeedResult> {
  if (sourceDbPaths.length === 0) return { seededDocs: 0, seededChunks: 0 };
  const expected = resolveExpectedProviderIdentity(targetStore);
  if (!expected) return { seededDocs: 0, seededChunks: 0 };
  const dimension = expected.dimension;
  const expectedBytes = dimension * 4;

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
  let targetProvenanceReady = false;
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
    if (!targetProvenanceReady) {
      ensureProvenanceSchema(targetDb);
      targetProvenanceReady = true;
    }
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
    batch: Array<{ hash: string; title: string; chunks: SeedChunk[] }>,
  ) => {
    if (batch.length === 0) return;
    ensureTargetInitialized(sourceState);
    const insertCv = targetDb.prepare(
      `INSERT OR REPLACE INTO content_vectors (hash, seq, pos, model, embed_fingerprint, total_chunks, embedded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertProv = targetDb.prepare(
      `INSERT OR REPLACE INTO ${PROVENANCE_TABLE} (hash, model, embed_fingerprint, title)
       VALUES (?, ?, ?, ?)`,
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
          insertProv.run(
            item.hash,
            sourceState.model,
            sourceState.fingerprint,
            item.title,
          );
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
      // embedding identity, title provenance, chunk metadata, row IDs, and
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
          !tableExists(sourceDb, PROVENANCE_TABLE) ||
          !tableExists(sourceDb, "content_vectors") ||
          !tableExists(sourceDb, VEC_ROWS_TABLE)
        ) {
          continue;
        }
        // Verify sqlite-vec can read the partitioned table before querying.
        sourceDb.prepare(`SELECT 1 FROM ${VEC_TABLE} LIMIT 0`).get();

        // Strictly require recorded embed-time title provenance matching the
        // target's effective extractTitle(body, MIN(path)).
        const selectProvenance = sourceDb.prepare(
          `SELECT title FROM ${PROVENANCE_TABLE}
           WHERE hash = ? AND model = ? AND embed_fingerprint = ?`,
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

        let batch: Array<{ hash: string; title: string; chunks: SeedChunk[] }> =
          [];
        for (const [hash, targetDoc] of [...pendingByHash.entries()]) {
          const provRow = selectProvenance.get(
            hash,
            sourceState.model,
            sourceState.fingerprint,
          ) as { title?: unknown } | undefined;
          if (provRow?.title !== targetDoc.title) continue;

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
          batch.push({ hash, title: targetDoc.title, chunks });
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
