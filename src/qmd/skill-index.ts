import { listConfinedFiles, resolveConfinedFile } from "../skills/paths.js";
import { createHash, randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { promises as fs } from "node:fs";
import type { Dirent } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { createStore, QMDStore } from "@wei840222/qmd";
import { parseInertYamlFrontmatter } from "../skills/frontmatter.js";
import { logger } from "../api.js";
import {
  formatErrorDiagnostic,
  safeErrorClassification,
} from "../error-diagnostics.js";
import type { BackgroundRunner } from "../subagent-runtime.js";
import { readJsonFile, withFileLock, writeJsonAtomic } from "../file-utils.js";
import type { AvailableSkill } from "../skills/types.js";
import type {
  ResolvedQmdConfig,
  ResolvedSkillHarnessPluginConfig,
  ResolvedSkillsConfig,
} from "../types.js";
import {
  buildStoreModels,
  normalizeEmbeddingModel,
} from "./provider-resolver.js";
import { weightedReciprocalRankFusion } from "./rrf.js";
import { createSkillIndexGc } from "./skill-index-gc.js";
import { updateIndexInWorker } from "./index-update.js";
import {
  prepareEmbeddingTitleProvenance,
  recordEmbeddingTitleProvenance,
} from "./vector-seed.js";
import {
  catalogSignature,
  skillsForCatalog,
  snapshotSkillSegment,
  readSnapshotMetadata,
  resolveSnapshotSkills,
  snapshotSignature,
  writeSnapshotMetadata,
  type SnapshotSkill,
} from "./snapshot-metadata.js";
import { needsVectorLayoutMigration } from "./vector-layout.js";

const META_COLLECTION = "skill-meta";
const BODY_COLLECTION = "skill-body";
const REFS_COLLECTION = "skill-references";
const INITIAL_RETRY_DELAY_MS = 5_000;
const MAX_RETRY_DELAY_MS = 60_000;
const DEFAULT_CANDIDATE_LIMIT = 40;
const MAX_EVIDENCE_PER_SKILL = 3;
const MAX_SEED_SOURCES = 8;
const BUILD_LOCK_BUSY = "BUILD_LOCK_BUSY";
const CATALOG_BUSY = "CATALOG_BUSY";
type RefreshPhase =
  | "lifetime-pin"
  | "build-lock"
  | "snapshot"
  | "store-open"
  | "vector-migration"
  | "update"
  | "mapping"
  | "embed"
  | "status";

const DIAGNOSTIC_MESSAGE_MAX = 180;
const SECRET_ASSIGNMENT =
  /((?:api[-_]?key|authorization|token|secret|password|credential)["']?\s*[:=]\s*(?:bearer\s+)?)(?:"[^"]*"|'[^']*'|\S+)/gi;

function refreshFailureReason(error: unknown): string {
  const code = errorCode(error);
  switch (code) {
    case CATALOG_BUSY:
      return "catalog-unavailable";
    case BUILD_LOCK_BUSY:
      return "build-lock-busy";
    case "PIN_UNAVAILABLE":
      return "lifetime-pin-unavailable";
    case "EMBEDDING_INCOMPLETE":
      return "embedding-incomplete";
    case "IDENTITY_MISMATCH":
      return "embedding-identity-mismatch";
    case "LEASE_BUSY":
      return "embedding-lease-busy";
    case "SQLITE_BUSY":
    case "SQLITE_LOCKED":
      return "database-busy";
    case "ETIMEDOUT":
    case "ESOCKETTIMEDOUT":
      return "request-timeout";
    case "EACCES":
    case "EPERM":
      return "permission-denied";
    case "ENOENT":
      return "file-missing";
    default:
      return "operation-failed";
  }
}

function errorCode(error: unknown): unknown {
  return error && typeof error === "object" && "code" in error
    ? error.code
    : undefined;
}

/** Name, code, and a redacted message. Never stack, cause, or raw provider bodies. */
export function safeErrorDiagnostic(error: unknown): {
  errorName?: string;
  errorCode?: string;
  errorMessage: string;
} {
  const name =
    error instanceof Error
      ? error.name
      : error && typeof error === "object" && "name" in error
        ? String(error.name)
        : undefined;
  const code = errorCode(error);
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "non-error throw";
  const redacted = raw
    .replace(SECRET_ASSIGNMENT, "$1[redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  const errorMessage =
    redacted.length > DIAGNOSTIC_MESSAGE_MAX
      ? `${redacted.slice(0, DIAGNOSTIC_MESSAGE_MAX - 3)}...`
      : redacted;
  return {
    ...(name ? { errorName: name.slice(0, 80) } : {}),
    ...(typeof code === "string" && code.length > 0 && code.length <= 80
      ? { errorCode: code }
      : {}),
    errorMessage: errorMessage || "empty error message",
  };
}

type QmdCreateStore = typeof createStore;

type SearchHit = {
  skillName: string;
  collection: string;
  path: string;
  score: number;
  snippet?: string;
  explain?: unknown;
};

export type SkillQmdEvidence = {
  collection: string;
  path: string;
  score: number;
  snippet?: string;
  explain?: unknown;
};

export type SkillQmdSearchHit = {
  name: string;
  score: number;
  semanticScore?: number;
  evidence?: SkillQmdEvidence[];
};

export type SkillQmdIndexStatus = "idle" | "building" | "ready" | "failed";

export interface SkillQmdIndex {
  schedule(agentId: string, input: SkillQmdScheduleInput): void;
  search(params: {
    agentId: string;
    query: string;
    limit: number;
    includeEvidence?: boolean;
    visibleSkills?: readonly AvailableSkill[];
    expansionContext?: string;
  }): Promise<SkillQmdSearchHit[] | undefined>;
  getStatus(agentId: string): SkillQmdIndexStatus;
  maintenance?(): Promise<void>;
  close(): Promise<void>;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

const COLLECTION_DIR_BY_NAME: Record<string, string> = {
  [META_COLLECTION]: "meta",
  [BODY_COLLECTION]: "body",
  [REFS_COLLECTION]: "references",
};

export function skillIdentityFromDocsPath(params: {
  docsRoot: string;
  filepath: string;
  collection: string;
}): { skillSegment?: string; relativePath?: string } {
  const { collection, filepath } = params;
  const directory = COLLECTION_DIR_BY_NAME[collection];
  if (!directory) return {};
  let relative = filepath;
  if (filepath.startsWith("qmd://")) {
    const prefix = `qmd://${collection}/`;
    if (!filepath.startsWith(prefix)) return {};
    relative = filepath.slice(prefix.length);
  } else if (path.isAbsolute(filepath)) {
    relative = path.relative(path.join(params.docsRoot, directory), filepath);
  }
  const [skillSegment, ...parts] = relative.split(
    path.sep === "/" ? "/" : /[\\/]/u,
  );
  if (
    !skillSegment ||
    !parts.length ||
    [skillSegment, ...parts].some(
      (part) => !part || part === "." || part === "..",
    )
  )
    return {};
  const file = parts.join("/");
  if (collection === REFS_COLLECTION) {
    return { skillSegment, relativePath: `references/${file}` };
  }
  const expected = collection === META_COLLECTION ? "meta.md" : "SKILL.md";
  return file === expected ? { skillSegment, relativePath: file } : {};
}

export function safePathSegment(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "_";
  const encoded = encodeURIComponent(trimmed)
    .replaceAll("*", "%2A")
    .replaceAll("!", "%21")
    .replaceAll("'", "%27")
    .replaceAll("(", "%28")
    .replaceAll(")", "%29")
    .replaceAll(".", "%2E");
  return encoded.length <= 180 ? encoded : `${hash(trimmed).slice(0, 24)}`;
}

async function listReferenceFiles(skillDir: string): Promise<string[]> {
  const referencesRoot = path.join(skillDir, "references");
  return (await listConfinedFiles(skillDir, referencesRoot)).map((file) =>
    path.relative(referencesRoot, file).split(path.sep).join("/"),
  );
}

function stripMarkdownFrontmatter(raw: string): string {
  try {
    return parseInertYamlFrontmatter(raw).content.trim();
  } catch {
    return raw.trim();
  }
}

function normalizeIndexedContent(content: string): string {
  const trimmed = content.trimEnd();
  return trimmed ? `${trimmed}\n` : "";
}

async function writeIndexedDocument(params: {
  contentPath: string;
  content: string;
}): Promise<void> {
  await fs.mkdir(path.dirname(params.contentPath), { recursive: true });
  const content = normalizeIndexedContent(params.content);
  const writeIfChanged = async (target: string, next: string) => {
    try {
      if ((await fs.readFile(target, "utf8")) === next) return;
    } catch {
      // New documents are written below.
    }
    await fs.writeFile(target, next, "utf8");
  };
  await writeIfChanged(params.contentPath, content);
}

function skillSnapshotCollections(
  docsRoot: string,
): Record<string, { path: string; pattern: string; ignore?: string[] }> {
  return {
    [META_COLLECTION]: {
      path: path.join(docsRoot, "meta"),
      pattern: "**/meta.md",
    },
    [BODY_COLLECTION]: {
      path: path.join(docsRoot, "body"),
      pattern: "**/SKILL.md",
    },
    [REFS_COLLECTION]: {
      path: path.join(docsRoot, "references"),
      pattern: "**/*",
      ignore: ["**/*.identity.json", "**/*.identity.yml"],
    },
  };
}

async function removeStaleSnapshotDocuments(
  docsRoot: string,
  expected: ReadonlySet<string>,
): Promise<void> {
  async function visit(directory: string): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    await Promise.all(
      entries.map(async (entry) => {
        const target = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          await visit(target);
          const children = await fs.readdir(target).catch(() => []);
          if (children.length === 0)
            await fs.rmdir(target).catch(() => undefined);
          return;
        }
        const relative = path
          .relative(docsRoot, target)
          .split(path.sep)
          .join("/");
        if (!expected.has(relative)) await fs.rm(target, { force: true });
      }),
    );
  }
  await visit(docsRoot);
}

export async function writeSkillSnapshot(params: {
  docsRoot: string;
  skills: readonly (AvailableSkill | SnapshotSkill)[];
}): Promise<
  Record<string, { path: string; pattern: string; ignore?: string[] }>
> {
  const metaRoot = path.join(params.docsRoot, "meta");
  const bodyRoot = path.join(params.docsRoot, "body");
  const referencesRoot = path.join(params.docsRoot, "references");
  await Promise.all([
    fs.mkdir(metaRoot, { recursive: true }),
    fs.mkdir(bodyRoot, { recursive: true }),
    fs.mkdir(referencesRoot, { recursive: true }),
  ]);

  const segments = params.skills.map(({ name }) => snapshotSkillSegment(name));
  if (new Set(segments).size !== segments.length) {
    throw new Error("Duplicate QMD snapshot path");
  }
  const expected = new Set<string>();
  for (const [i, skill] of params.skills.entries()) {
    const skillSegment = segments[i];
    const skillDir =
      "realDirectory" in skill
        ? skill.realDirectory
        : path.dirname(skill.location);
    const metaPath = path.join(metaRoot, skillSegment, "meta.md");
    const bodyPath = path.join(bodyRoot, skillSegment, "SKILL.md");
    expected.add(`meta/${skillSegment}/meta.md`);
    expected.add(`body/${skillSegment}/SKILL.md`);
    await writeIndexedDocument({
      contentPath: metaPath,
      content: `# ${skill.name}\n\n${skill.description}`.trim(),
    });

    let bodyContent = "";
    try {
      const location =
        "realLocation" in skill ? skill.realLocation : skill.location;
      const bodySource = await resolveConfinedFile(skillDir, location);
      if ("realLocation" in skill && bodySource !== skill.realLocation) {
        throw Object.assign(new Error("QMD skill source changed"), {
          code: "SOURCE_CHANGED",
        });
      }
      if (!bodySource)
        throw new Error(
          "Skill body is outside the skill root or not a regular file",
        );
      bodyContent = await fs.readFile(bodySource, "utf8");
    } catch (error) {
      if (errorCode(error) === "SOURCE_CHANGED") throw error;
      logger.warn(
        formatErrorDiagnostic(
          "failed to read skill body for QMD snapshot",
          error,
        ),
      );
      bodyContent = skill.description;
    }
    await writeIndexedDocument({
      contentPath: bodyPath,
      content: stripMarkdownFrontmatter(bodyContent),
    });

    for (const relative of await listReferenceFiles(skillDir)) {
      const sourcePath = path.join(skillDir, "references", relative);
      const confinedSource = await resolveConfinedFile(skillDir, sourcePath);
      if (!confinedSource) continue;
      const targetPath = path.join(referencesRoot, skillSegment, relative);
      expected.add(`references/${skillSegment}/${relative}`);
      let content = "";
      try {
        content = await fs.readFile(confinedSource, "utf8");
      } catch (error) {
        logger.warn(
          formatErrorDiagnostic(
            "failed to read skill reference for QMD snapshot",
            error,
          ),
        );
        continue;
      }
      await writeIndexedDocument({
        contentPath: targetPath,
        content: stripMarkdownFrontmatter(content),
      });
    }
  }

  await removeStaleSnapshotDocuments(params.docsRoot, expected);
  return skillSnapshotCollections(params.docsRoot);
}

function searchSnippet(raw: string | undefined): string | undefined {
  return raw
    ? stripMarkdownFrontmatter(raw).slice(0, 240) || undefined
    : undefined;
}

function hitId(
  hit: Pick<SearchHit, "skillName" | "collection" | "path">,
): string {
  return `${hit.skillName}\u0000${hit.collection}\u0000${hit.path}`;
}
function deriveEvidenceScore(explain: unknown): number | undefined {
  if (!explain || typeof explain !== "object") return undefined;
  let max = Number.NEGATIVE_INFINITY;
  let found = false;
  const record = explain as Record<string, unknown>;
  const sources = [record.vectorScores, record.ftsScores];
  for (const source of sources) {
    if (!Array.isArray(source)) continue;
    for (const value of source) {
      if (typeof value === "number" && Number.isFinite(value)) {
        if (value > max) max = value;
        found = true;
      }
    }
  }
  return found ? max : undefined;
}

function parseStoreHits(params: {
  results: readonly {
    body?: string;
    filepath?: string;
    file?: string;
    score: number;
    explain?: unknown;
  }[];
  collection: string;
  docsRoot: string;
  namesBySegment: ReadonlyMap<string, string>;
}): SearchHit[] {
  const hits: SearchHit[] = [];
  for (const result of params.results) {
    if (!Number.isFinite(result.score)) continue;
    const filepath = result.filepath || result.file;
    if (!filepath) continue;
    const { skillSegment, relativePath } = skillIdentityFromDocsPath({
      docsRoot: params.docsRoot,
      filepath,
      collection: params.collection,
    });
    const skillName = skillSegment && params.namesBySegment.get(skillSegment);
    if (!skillName || !relativePath) continue;
    const snippet = searchSnippet(result.body);
    hits.push({
      skillName,
      collection: params.collection,
      path: relativePath,
      score: result.score,
      ...(snippet ? { snippet } : {}),
      ...(result.explain === undefined ? {} : { explain: result.explain }),
    });
  }
  return hits;
}

export type SkillQmdIndexConfigProvider = () =>
  | ResolvedQmdConfig
  | { qmd: ResolvedQmdConfig; skills?: ResolvedSkillsConfig }
  | ResolvedSkillHarnessPluginConfig;

export interface SkillQmdScheduleInput {
  skills: readonly AvailableSkill[];
  sourceRoots?: readonly string[];
}

export function skillIndexFingerprint(params: {
  embeddingModel: string;
  embeddingDimension: number;
  catalog: string;
}): string {
  return hash(
    JSON.stringify({
      format: "visibility-v2",
      embeddingModel: normalizeEmbeddingModel(params.embeddingModel),
      embeddingDimension: params.embeddingDimension,
      catalog: params.catalog,
    }),
  );
}

type AgentIndexState = {
  fingerprint?: string;
  expectedFingerprint?: string;
  allowedSkillNames: Set<string>;
  requestedSkills?: readonly SnapshotSkill[];
  scheduling?: Promise<void>;
  recoveryFingerprint?: string;
};

type SharedIndexState = {
  fingerprint: string;
  catalog?: string;
  root: string;
  docsRoot: string;
  databasePath: string;
  status: SkillQmdIndexStatus;
  store?: QMDStore;
  opening?: Promise<QMDStore | undefined>;
  connectionSignature?: string;
  discoveryGeneration?: string | null;
  releasePin?: () => void;
  pinning?: Promise<boolean>;
  retiring?: Promise<void>;
  retirementRetryTimer?: unknown;
  retirementFailures?: number;
  activeOperations: number;
  drained?: Promise<void>;
  resolveDrained?: () => void;
  refreshing?: Promise<void>;
  retryTimer?: unknown;
  consecutiveFailures: number;
  nextRetryAtMs: number;
  needsEmbedding: number;
  /** Next embed clears vectors. Only a vector-space mismatch sets this. */
  forceEmbeddingRebuild: boolean;
  lastRefreshError?: unknown;
  agentIds: Set<string>;
  skillsByAgent: Map<string, readonly SnapshotSkill[]>;
  publishedSkills: Map<string, readonly SnapshotSkill[]>;
  seedFingerprints: Set<string>;
  rejectedCatalog?: true;
  revision: number;
  /** Set when an unchanged-metadata schedule arrives mid-refresh so one freshness recheck runs after a successful pass. */
  recheckAfterRefresh: boolean;
  refreshSignature?: string;
  refreshedConnection?: string;
  pendingLexicalConnection?: string;
  publishedConnection?: string;
  usable: boolean;
};

function retryDelayMs(failures: number): number {
  return Math.min(
    INITIAL_RETRY_DELAY_MS * 2 ** (failures - 1),
    MAX_RETRY_DELAY_MS,
  );
}

function normalizeAgentId(agentId: string): string {
  return agentId.trim().toLowerCase() || "main";
}

export function createSkillQmdIndex(params: {
  dataRoot: string;
  config: SkillQmdIndexConfigProvider;
  createStore?: QmdCreateStore;
  readOnly?: boolean;
  runInBackgroundContext?: BackgroundRunner;
  activeAgentIds?: () => readonly string[] | undefined;
  nowMs?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}): SkillQmdIndex & { stopAdmission(): void } {
  const runInBackgroundContext =
    params.runInBackgroundContext ?? ((run) => run());
  const runBackgroundTask = (
    run: () => void | Promise<void>,
  ): Promise<void> => {
    const failed = (error: unknown) => {
      logger.warn(
        formatErrorDiagnostic("qmd skill background work failed", error),
      );
    };
    try {
      return Promise.resolve(runInBackgroundContext(run)).catch(failed);
    } catch (error) {
      failed(error);
      return Promise.resolve();
    }
  };
  const agents = new Map<string, AgentIndexState>();
  const refreshController = new AbortController();
  const refreshSignal = refreshController.signal;
  let admissionStopped = false;
  let closed = false;
  const indexes = new Map<string, SharedIndexState>();
  const skillsRoot = path.join(params.dataRoot, "qmd", "skills");
  const indexesRoot = path.join(skillsRoot, "indexes");
  const mappingsRoot = path.join(skillsRoot, "agents");
  const now = () => params.nowMs?.() ?? Date.now();
  const gc = createSkillIndexGc({ skillsRoot, nowMs: now });
  let maintenanceWork: Promise<void> | undefined;
  let discoveryWork = Promise.resolve();
  let schedulingWork = Promise.resolve<unknown>(undefined);
  const setTimer =
    params.setTimer ??
    ((callback: () => void, delayMs: number) => setTimeout(callback, delayMs));
  const clearTimer =
    params.clearTimer ??
    ((timer: unknown) => clearTimeout(timer as NodeJS.Timeout));

  function config(): { qmd: ResolvedQmdConfig; skills?: ResolvedSkillsConfig } {
    const raw = params.config();
    if ("qmd" in raw) {
      return { qmd: raw.qmd, ...(raw.skills ? { skills: raw.skills } : {}) };
    }
    const skills =
      "skills" in (raw as Record<string, unknown>)
        ? (raw as ResolvedQmdConfig & { skills?: ResolvedSkillsConfig }).skills
        : undefined;
    return { qmd: raw, ...(skills ? { skills } : {}) };
  }

  function indexState(fingerprint: string): SharedIndexState {
    const existing = indexes.get(fingerprint);
    if (existing) return existing;
    const root = path.join(indexesRoot, fingerprint);
    const created: SharedIndexState = {
      fingerprint,
      root,
      docsRoot: path.join(root, "docs"),
      databasePath: path.join(root, "skill-search.sqlite"),
      status: "idle",
      consecutiveFailures: 0,
      forceEmbeddingRebuild: false,
      nextRetryAtMs: 0,
      needsEmbedding: 0,
      agentIds: new Set(),
      skillsByAgent: new Map(),
      publishedSkills: new Map(),
      seedFingerprints: new Set(),
      revision: 0,
      recheckAfterRefresh: false,
      usable: false,
      activeOperations: 0,
    };
    indexes.set(fingerprint, created);
    return created;
  }

  function agentState(agentId: string): AgentIndexState {
    const existing = agents.get(agentId);
    if (existing) return existing;
    const created: AgentIndexState = {
      allowedSkillNames: new Set(),
    };
    agents.set(agentId, created);
    return created;
  }

  function mappingPath(agentId: string): string {
    return path.join(mappingsRoot, `${safePathSegment(agentId)}.json`);
  }

  async function writeAgentMapping(
    agentId: string,
    fingerprint: string,
    names: Set<string>,
    isCurrent: () => boolean,
  ): Promise<boolean> {
    const target = mappingPath(agentId);
    const written = await gc.withCatalog(
      async () => {
        await fs.mkdir(mappingsRoot, { recursive: true });
        if (!(await fs.lstat(mappingsRoot)).isDirectory())
          throw new Error("Unsafe QMD mapping directory");
        if (closed || !isCurrent()) return false;
        writeJsonAtomic(target, {
          schemaVersion: 2,
          fingerprint,
          allowedSkillNames: [...names].sort(),
        });
        gc.markReferenced(fingerprint);
        return true;
      },
      1_000,
      "mapping-publish",
    );
    if (written === undefined)
      throw Object.assign(new Error("qmd skill catalog is busy"), {
        code: CATALOG_BUSY,
      });
    return written;
  }

  async function loadExistingIndexCatalog(): Promise<void> {
    let entries: Dirent[] = [];
    try {
      entries = await fs.readdir(indexesRoot, { withFileTypes: true });
    } catch (error) {
      if (!(
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "ENOENT"
      )) {
        logger.warn(
          formatErrorDiagnostic(
            "failed to load qmd skill index catalog",
            error,
          ),
        );
      }
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[a-f0-9]{64}$/u.test(entry.name)) continue;
      const state = indexState(entry.name);
      try {
        await Promise.all([
          fs.access(state.databasePath),
          fs.access(state.docsRoot),
        ]);
        const metadata = readSnapshotMetadata(state.root);
        if (metadata) {
          state.publishedSkills = new Map(Object.entries(metadata.agents));
          if (metadata.ready) {
            state.refreshSignature = metadata.signature;
            state.publishedConnection = metadata.connection;
          }
        }
        state.usable = Boolean(
          params.createStore ||
          metadata?.ready !== false ||
          metadata.lexicalReady === true,
        );
        state.status = state.usable ? "ready" : "idle";
      } catch {
        indexes.delete(entry.name);
      }
    }

    let mappings: Dirent[] = [];
    try {
      mappings = await fs.readdir(mappingsRoot, { withFileTypes: true });
    } catch (error) {
      if (!(
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "ENOENT"
      )) {
        logger.warn(
          formatErrorDiagnostic(
            "failed to load qmd skill agent mappings",
            error,
          ),
        );
      }
    }
    for (const entry of mappings) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      try {
        const parsed = JSON.parse(
          await fs.readFile(path.join(mappingsRoot, entry.name), "utf8"),
        ) as {
          schemaVersion?: unknown;
          fingerprint?: unknown;
          allowedSkillNames?: unknown;
        };
        if (
          parsed.schemaVersion !== 2 ||
          typeof parsed.fingerprint !== "string" ||
          !/^[a-f0-9]{64}$/u.test(parsed.fingerprint)
        )
          continue;
        const shared = indexes.get(parsed.fingerprint);
        if (!shared) continue;
        const encodedAgentId = entry.name.slice(0, -".json".length);
        let agentId: string;
        try {
          agentId = decodeURIComponent(encodedAgentId);
        } catch {
          agentId = encodedAgentId;
        }
        const agent = agentState(agentId);
        if (shared.usable) agent.fingerprint = parsed.fingerprint;
        agent.expectedFingerprint = parsed.fingerprint;
        agent.allowedSkillNames = new Set(
          Array.isArray(parsed.allowedSkillNames)
            ? parsed.allowedSkillNames.filter(
                (value): value is string => typeof value === "string",
              )
            : [],
        );
        shared.agentIds.add(agentId);
      } catch {
        // Invalid mappings fail open and are replaced by the next schedule.
      }
    }
  }

  const initialization = params.readOnly
    ? Promise.resolve()
    : runBackgroundTask(loadExistingIndexCatalog);

  type DiscoveryMapping = {
    fingerprint: string;
    names: Set<string>;
    lexicalGeneration: string | null;
  };

  async function readDiscoveryMapping(
    agentId: string,
  ): Promise<DiscoveryMapping | undefined> {
    try {
      if (
        !(await fs.lstat(mappingsRoot)).isDirectory() ||
        !(await fs.lstat(mappingPath(agentId))).isFile()
      )
        return;
      const value = readJsonFile<unknown>(mappingPath(agentId));
      if (!value || typeof value !== "object") return;
      const parsed = value as Record<string, unknown>;
      if (
        parsed.schemaVersion !== 2 ||
        typeof parsed.fingerprint !== "string" ||
        !/^[a-f0-9]{64}$/u.test(parsed.fingerprint) ||
        !Array.isArray(parsed.allowedSkillNames) ||
        !parsed.allowedSkillNames.every(
          (name): name is string =>
            typeof name === "string" && name.trim().length > 0,
        )
      )
        return;
      const root = path.join(indexesRoot, parsed.fingerprint);
      if (
        !(await fs.lstat(indexesRoot)).isDirectory() ||
        !(await fs.lstat(root)).isDirectory() ||
        !(await fs.lstat(path.join(root, "docs"))).isDirectory() ||
        !(await fs.lstat(path.join(root, "skill-search.sqlite"))).isFile()
      )
        return;
      const metadata = readSnapshotMetadata(root);
      if (metadata?.ready === false && metadata.lexicalReady !== true) return;
      return {
        fingerprint: parsed.fingerprint,
        names: new Set(parsed.allowedSkillNames),
        lexicalGeneration:
          metadata?.lexicalGeneration ?? metadata?.signature ?? null,
      };
    } catch {
      return;
    }
  }

  function bindDiscovery(agentId: string, mapping?: DiscoveryMapping): void {
    const agent = agentState(agentId);
    if (agent.fingerprint !== mapping?.fingerprint && agent.fingerprint)
      indexes.get(agent.fingerprint)?.agentIds.delete(agentId);
    agent.fingerprint = mapping?.fingerprint;
    agent.expectedFingerprint = mapping?.fingerprint;
    agent.allowedSkillNames = mapping?.names ?? new Set();
    if (mapping) {
      const state = indexState(mapping.fingerprint);
      referenceStore(state, agentId);
      state.usable = true;
    }
  }

  function clearRetirementRetry(state: SharedIndexState): void {
    if (state.retirementRetryTimer !== undefined) {
      clearTimer(state.retirementRetryTimer);
      state.retirementRetryTimer = undefined;
    }
    state.retirementFailures = undefined;
  }

  function referenceStore(state: SharedIndexState, agentId: string): void {
    state.agentIds.add(agentId);
    clearRetirementRetry(state);
  }

  function armRetirementRetry(
    state: SharedIndexState,
    isReferenced: () => boolean,
  ): void {
    if (
      admissionStopped ||
      isReferenced() ||
      state.retirementRetryTimer !== undefined
    )
      return;
    const failures = (state.retirementFailures ?? 0) + 1;
    state.retirementFailures = failures;
    try {
      state.retirementRetryTimer = runInBackgroundContext(() =>
        setTimer(() => {
          state.retirementRetryTimer = undefined;
          if (admissionStopped) return Promise.resolve();
          return runBackgroundTask(() => retireIdleStore(state, isReferenced));
        }, retryDelayMs(failures)),
      );
    } catch (error) {
      logger.warn(
        formatErrorDiagnostic(
          "qmd skill retirement retry admission failed",
          error,
        ),
      );
    }
  }

  function retireIdleStore(
    state: SharedIndexState,
    isReferenced = () => state.agentIds.size > 0,
  ): Promise<void> | undefined {
    if (
      admissionStopped ||
      isReferenced() ||
      state.retirementRetryTimer !== undefined ||
      state.activeOperations ||
      state.refreshing ||
      state.opening ||
      state.pinning ||
      state.retiring
    )
      return;
    clearRetryTimer(state);
    if (!state.releasePin) return;
    const retiring = (async () => {
      try {
        if (state.store) await state.store.close();
        state.store = undefined;
        state.connectionSignature = undefined;
        state.releasePin?.();
        state.releasePin = undefined;
        clearRetirementRetry(state);
      } catch (error) {
        logger.warn(
          `failed to close retired qmd skill index ${JSON.stringify({
            fingerprint: state.fingerprint,
            ...safeErrorClassification(error),
          })}`,
        );
        armRetirementRetry(state, isReferenced);
      }
    })().finally(() => {
      state.retiring = undefined;
    });
    state.retiring = retiring;
    return retiring;
  }

  function retireDiscoveryStores(): void {
    for (const state of indexes.values()) {
      void retireIdleStore(state);
    }
  }

  function acquireDiscovery(agentId: string) {
    const work = discoveryWork.then(async () => {
      if (closed) return;
      // Pin outside the catalog lock: acquire() itself takes that lock.
      const mapping = await gc.withCatalog(
        () => readDiscoveryMapping(agentId),
        1_000,
        "discovery-read",
      );
      if (!mapping || closed) {
        bindDiscovery(agentId);
        return;
      }
      const state = indexState(mapping.fingerprint);
      if (!(await pinState(state, false)) || closed) {
        bindDiscovery(agentId);
        return;
      }
      const current = await gc.withCatalog(
        () => readDiscoveryMapping(agentId),
        1_000,
        "discovery-read",
      );
      if (!current || current.fingerprint !== mapping.fingerprint || closed) {
        bindDiscovery(agentId);
        return;
      }
      bindDiscovery(agentId, current);
      const lease = await acquireStore(state);
      if (!lease) return;
      let transferred = false;
      try {
        // Opening/rotation may have yielded across another process's publication.
        const latest = await gc.withCatalog(
          () => readDiscoveryMapping(agentId),
          1_000,
          "discovery-read",
        );
        if (!latest || latest.fingerprint !== current.fingerprint || closed) {
          bindDiscovery(agentId);
          return;
        }
        bindDiscovery(agentId, latest);
        if (!params.createStore) {
          // A different plugin instance or process may have published this snapshot.
          if (
            state.discoveryGeneration !== undefined &&
            state.discoveryGeneration !== latest.lexicalGeneration
          ) {
            lease.store.internal.clearCache();
          }
          state.discoveryGeneration = latest.lexicalGeneration;
        }
        transferred = true;
        return { state, lease, names: latest.names };
      } finally {
        if (!transferred) lease.release();
      }
    });
    discoveryWork = work.then(
      () => {
        retireDiscoveryStores();
      },
      () => {
        retireDiscoveryStores();
      },
    );
    return work;
  }

  function storeConnection() {
    const { qmd } = config();
    const connection = {
      models: buildStoreModels(qmd),
      remoteRequestTimeoutMs: qmd.timeoutMs,
    };
    const { embed_api_key, generate_api_key, jev_api_key, ...publicModels } =
      connection.models;
    return {
      ...connection,
      signature: hash(JSON.stringify(connection)),
      publicSignature: hash(
        JSON.stringify({
          models: publicModels,
          remoteRequestTimeoutMs: qmd.timeoutMs,
        }),
      ),
    };
  }

  function waitForOperations(state: SharedIndexState): Promise<void> {
    return state.drained ?? Promise.resolve();
  }

  function nativeVectorMigrationNeeded(state: SharedIndexState): boolean {
    if (params.createStore) return false;
    using db = new DatabaseSync(state.databasePath, { readOnly: true });
    return needsVectorLayoutMigration(db);
  }

  async function openConfiguredStore(
    state: SharedIndexState,
    connection: ReturnType<typeof storeConnection>,
    readOnly = false,
  ): Promise<QMDStore> {
    if (
      !connection.models.embed_api_url ||
      !connection.models.embed_api_model ||
      !connection.models.generate_api_url ||
      !connection.models.generate_api_model
    )
      throw new Error(
        "QMD embedding and expansion endpoints must be configured.",
      );
    const createQmdStore =
      params.createStore ?? (await import("@wei840222/qmd")).createStore;
    const store = await createQmdStore({
      dbPath: state.databasePath,
      ...(readOnly ? { readOnly: true } : {}),
      config: {
        collections: skillSnapshotCollections(state.docsRoot),
        models: connection.models,
      },
      remoteRequestTimeoutMs: connection.remoteRequestTimeoutMs,
    });
    if (readOnly && !params.createStore) {
      try {
        // QMD still reads the legacy on-disk expansion cache in read-only
        // mode, and its keys omit the provider URL. Use only its memory cache.
        store.internal.db.exec(
          "CREATE TEMP VIEW llm_cache AS SELECT * FROM main.llm_cache WHERE 0",
        );
        store.internal.clearCache();
      } catch (error) {
        await store.close();
        throw error;
      }
    }
    return store;
  }

  async function pinState(
    state: SharedIndexState,
    allowCreate: boolean,
  ): Promise<boolean> {
    await state.retiring;
    if (closed) return false;
    if (state.releasePin) return true;
    if (state.pinning) return state.pinning;
    const pinning = gc
      .acquire(state.fingerprint, allowCreate)
      .then((release) => {
        state.releasePin = release;
        return Boolean(release);
      });
    state.pinning = pinning;
    try {
      return await pinning;
    } finally {
      if (state.pinning === pinning) state.pinning = undefined;
    }
  }

  function ensureStore(state: SharedIndexState): Promise<QMDStore | undefined> {
    if (closed) return Promise.resolve(undefined);
    if (state.retiring) return state.retiring.then(() => ensureStore(state));
    if (state.opening) return state.opening;
    if (
      state.store &&
      state.connectionSignature === storeConnection().signature
    )
      return Promise.resolve(state.store);
    const opening = (async () => {
      try {
        if (!(await pinState(state, false))) return;
        await waitForOperations(state);
        while (!closed) {
          const previous = state.store;
          if (previous) await previous.close();
          state.store = undefined;
          state.connectionSignature = undefined;
          if (closed) return;
          if (!params.readOnly && nativeVectorMigrationNeeded(state)) return;
          const connection = storeConnection();
          const store = await openConfiguredStore(
            state,
            connection,
            params.readOnly || !params.createStore,
          );
          state.store = store;
          state.connectionSignature = connection.signature;
          // Configuration can change while opening. Do not lend a stale store.
          if (closed) return;
          if (connection.signature !== storeConnection().signature) continue;
          if (state.usable) state.status = "ready";
          return store;
        }
      } catch (error) {
        state.lastRefreshError = error;
        state.status = "failed";
        logger.warn(
          `failed to open qmd skill index ${JSON.stringify({
            fingerprint: state.fingerprint,
            ...safeErrorClassification(error),
          })}`,
        );
        return;
      }
    })();
    state.opening = opening;
    void opening.finally(() => {
      if (state.opening === opening) state.opening = undefined;
    });
    return opening;
  }

  async function acquireStore(state: SharedIndexState) {
    while (!closed) {
      const store = await ensureStore(state);
      if (!store || closed) {
        void retireIdleStore(state);
        return;
      }
      // Another caller may have begun a rotation while this caller resumed.
      if (
        state.opening ||
        state.retiring ||
        state.connectionSignature !== storeConnection().signature
      )
        continue;
      state.activeOperations += 1;
      if (state.activeOperations === 1) {
        state.drained = new Promise<void>((resolve) => {
          state.resolveDrained = resolve;
        });
      }
      return {
        store,
        release() {
          state.activeOperations -= 1;
          if (state.activeOperations === 0) {
            state.resolveDrained?.();
            state.drained = undefined;
            state.resolveDrained = undefined;
            void retireIdleStore(state);
          }
        },
      };
    }
  }

  function clearRetryTimer(state: SharedIndexState): void {
    if (state.retryTimer === undefined) return;
    clearTimer(state.retryTimer);
    state.retryTimer = undefined;
  }

  function resetRetryState(state: SharedIndexState): void {
    clearRetryTimer(state);
    if (state.consecutiveFailures > 0) {
      logger.info(
        `qmd skill index refresh recovered ${JSON.stringify({ fingerprint: state.fingerprint, previousFailures: state.consecutiveFailures, searchable: state.usable })}`,
      );
    }
    state.consecutiveFailures = 0;
    state.nextRetryAtMs = 0;
    state.lastRefreshError = undefined;
  }

  function mergedAgents(
    state: SharedIndexState,
  ): Map<string, readonly SnapshotSkill[]> {
    return new Map([...state.publishedSkills, ...state.skillsByAgent]);
  }

  function sameMembers(
    published: ReadonlyMap<string, readonly SnapshotSkill[]>,
    current: ReadonlyMap<string, readonly SnapshotSkill[]>,
  ): boolean {
    return (
      published.size === current.size &&
      [...current].every(
        ([id, skills]) =>
          JSON.stringify(published.get(id)) === JSON.stringify(skills),
      )
    );
  }

  function readPublishedMembers(
    state: SharedIndexState,
    metadata: ReturnType<typeof readSnapshotMetadata>,
  ) {
    if (!metadata) return;
    const active = params.activeAgentIds?.();
    const members = Object.entries(metadata.agents).filter(([agentId]) => {
      // Pending publications reserve winners until the writer finishes.
      if (!metadata.ready) return true;
      try {
        const mapping = readJsonFile<{
          schemaVersion?: unknown;
          fingerprint?: unknown;
        }>(mappingPath(agentId));
        return (
          mapping.schemaVersion !== 2 ||
          mapping.fingerprint === state.fingerprint
        );
      } catch (error) {
        return (
          errorCode(error) !== "ENOENT" || !active || active.includes(agentId)
        );
      }
    });
    state.publishedSkills = new Map(members);
  }

  function armRetry(state: SharedIndexState): void {
    if (admissionStopped || state.retryTimer !== undefined) return;
    const delayMs = Math.max(0, state.nextRetryAtMs - now());
    try {
      state.retryTimer = runInBackgroundContext(() =>
        setTimer(() => {
          state.retryTimer = undefined;
          if (admissionStopped) return Promise.resolve();
          return runBackgroundTask(() => startRefresh(state));
        }, delayMs),
      );
    } catch (error) {
      logger.warn(
        formatErrorDiagnostic("qmd skill retry admission failed", error),
      );
    }
  }

  function recordRefreshProblem(
    state: SharedIndexState,
    error: unknown,
    phase: RefreshPhase,
  ): void {
    state.consecutiveFailures += 1;
    const delayMs = retryDelayMs(state.consecutiveFailures);
    state.nextRetryAtMs = now() + delayMs;
    state.lastRefreshError = error;
    // Sticky until embed returns. A later timeout must not drop the forced rebuild.
    if (phase === "embed" && errorCode(error) === "IDENTITY_MISMATCH") {
      state.forceEmbeddingRebuild = true;
    }
    state.status = state.usable ? "ready" : "failed";
    // The host PluginLogger accepts a single string; only fixed safe fields survive.
    logger.warn(
      `failed to refresh qmd skill index ${JSON.stringify({
        fingerprint: state.fingerprint,
        phase,
        reason: refreshFailureReason(error),
        searchable: state.usable,
        consecutiveFailures: state.consecutiveFailures,
        retryDelayMs: delayMs,
        ...safeErrorDiagnostic(error),
      })}`,
    );
    armRetry(state);
  }

  async function bindAgents(
    state: SharedIndexState,
    snapshotAgents: ReadonlyMap<string, readonly SnapshotSkill[]>,
  ): Promise<void> {
    for (const agentId of state.agentIds) {
      if (admissionStopped) return;
      const agent = agents.get(agentId);
      const skills = snapshotAgents.get(agentId);
      if (
        !agent ||
        !skills ||
        agent.expectedFingerprint !== state.fingerprint ||
        !sameSnapshotSkills(agent.requestedSkills, skills)
      )
        continue;
      const names = new Set(skills.map(({ name }) => name));
      if (
        agent.fingerprint === state.fingerprint &&
        names.size === agent.allowedSkillNames.size &&
        [...names].every((name) => agent.allowedSkillNames.has(name))
      )
        continue;
      const isCurrent = () =>
        !admissionStopped &&
        sameSnapshotSkills(agent.requestedSkills, skills) &&
        agent.expectedFingerprint === state.fingerprint;
      const written = await writeAgentMapping(
        agentId,
        state.fingerprint,
        names,
        isCurrent,
      );
      if (!written || !isCurrent()) continue;
      agent.fingerprint = state.fingerprint;
      agent.allowedSkillNames = names;
      const legacySegment = safePathSegment(agentId);
      if (!["indexes", "agents", "leases"].includes(legacySegment)) {
        await fs
          .rm(path.join(skillsRoot, legacySegment), {
            recursive: true,
            force: true,
          })
          .catch(() => undefined);
      }
    }
  }

  function sameSnapshotSkills(
    left: readonly SnapshotSkill[] | undefined,
    right: readonly SnapshotSkill[] | undefined,
  ): boolean {
    if (!left || !right || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) {
      const a = left[i]!;
      const b = right[i]!;
      if (
        a.name !== b.name ||
        a.description !== b.description ||
        a.location !== b.location ||
        a.realLocation !== b.realLocation ||
        a.realDirectory !== b.realDirectory
      ) {
        return false;
      }
    }
    return true;
  }

  async function acquireSeedSources(
    targetFingerprint: string,
    preferred: ReadonlySet<string>,
  ): Promise<{ paths: string[]; releaseAll: () => void }> {
    const ordered: string[] = [];
    const seen = new Set<string>([targetFingerprint]);
    const pushCandidate = (fp: string) => {
      if (seen.has(fp) || !/^[a-f0-9]{64}$/u.test(fp)) return;
      seen.add(fp);
      ordered.push(fp);
    };
    for (const fp of preferred) pushCandidate(fp);
    // Prefer already-ready in-memory indexes before partially built ones.
    for (const candidate of indexes.values()) {
      if (candidate.status === "ready" && candidate.refreshSignature) {
        pushCandidate(candidate.fingerprint);
      }
    }
    for (const candidate of indexes.values()) {
      if (candidate.usable) pushCandidate(candidate.fingerprint);
    }
    if (ordered.length < MAX_SEED_SOURCES) {
      try {
        const entries = await fs.readdir(indexesRoot, { withFileTypes: true });
        const diskCandidates: Array<{ fp: string; mtimeMs: number }> = [];
        for (const entry of entries) {
          if (!entry.isDirectory() || seen.has(entry.name)) continue;
          if (!/^[a-f0-9]{64}$/u.test(entry.name)) continue;
          const dbPath = path.join(
            indexesRoot,
            entry.name,
            "skill-search.sqlite",
          );
          try {
            const st = await fs.stat(dbPath);
            if (st.isFile() && st.size > 0) {
              diskCandidates.push({ fp: entry.name, mtimeMs: st.mtimeMs });
            }
          } catch {
            // Skip incomplete or absent index directories.
          }
        }
        diskCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const item of diskCandidates) {
          if (ordered.length >= MAX_SEED_SOURCES) break;
          pushCandidate(item.fp);
        }
      } catch {
        // Ignore unreadable indexesRoot; seeding is best-effort.
      }
    }

    const paths: string[] = [];
    const releases: Array<() => void> = [];
    for (const fp of ordered.slice(0, MAX_SEED_SOURCES)) {
      if (admissionStopped) break;
      // Temporary donor pin: blocks GC deletion while reading without clearing orphanSince.
      const release = await gc.acquire(fp, false, { markReferenced: false });
      if (!release) continue;
      releases.push(release);
      paths.push(path.join(indexesRoot, fp, "skill-search.sqlite"));
    }
    return {
      paths,
      releaseAll: () => {
        for (const release of releases.splice(0)) {
          try {
            release();
          } catch {
            // Best-effort lease release.
          }
        }
      },
    };
  }

  async function refreshIndex(state: SharedIndexState): Promise<boolean> {
    if (admissionStopped) return true;
    clearRetryTimer(state);
    if (!state.store) state.status = "building";
    if (!(await pinState(state, true))) {
      if (!admissionStopped)
        recordRefreshProblem(
          state,
          Object.assign(new Error("qmd skill catalog is busy"), {
            code: "PIN_UNAVAILABLE",
          }),
          "lifetime-pin",
        );
      return false;
    }
    let phase: RefreshPhase = "build-lock";
    let failed = false;
    const locked = await withFileLock(
      state.root,
      async () => {
        if (admissionStopped) return true;
        try {
          phase = "snapshot";
          await fs.mkdir(state.root, { recursive: true });
          // The build lock also fences other plugin generations. Merge their
          // published members before rewriting a snapshot or publishing mappings.
          const metadata = readSnapshotMetadata(state.root);
          readPublishedMembers(state, metadata);
          const snapshotAgents = mergedAgents(state);
          if (!snapshotAgents.size) return true;
          const skills =
            state.catalog && skillsForCatalog(snapshotAgents, state.catalog);
          if (!skills) {
            throw new Error("QMD index membership changed during scheduling");
          }
          const signature = await snapshotSignature(skills);
          const settings = storeConnection();
          const { signature: connection, publicSignature } = settings;
          const persistedAgents = Object.fromEntries(snapshotAgents);
          const sameConnection = state.refreshedConnection
            ? state.refreshedConnection === connection
            : metadata?.connection === publicSignature;
          const matchingSnapshot =
            state.usable &&
            sameConnection &&
            metadata?.ready &&
            metadata.signature === signature;
          const migrateVectors =
            matchingSnapshot && nativeVectorMigrationNeeded(state);
          if (
            matchingSnapshot &&
            (migrateVectors || !state.consecutiveFailures)
          ) {
            if (admissionStopped) return true;
            if (migrateVectors) {
              phase = "vector-migration";
              await updateIndexInWorker(
                { dbPath: state.databasePath, migrateVectorLayout: true },
                { shutdownSignal: refreshSignal },
              );
              if (admissionStopped) return true;
              resetRetryState(state);
            }
            phase = "mapping";
            if (
              !sameMembers(
                new Map(Object.entries(metadata.agents)),
                snapshotAgents,
              )
            ) {
              writeSnapshotMetadata(state.root, {
                signature,
                connection: publicSignature,
                ready: true,
                lexicalGeneration: metadata.lexicalGeneration,
                agents: persistedAgents,
              });
            }
            state.publishedSkills = snapshotAgents;
            state.refreshSignature = signature;
            state.publishedConnection = publicSignature;
            state.refreshedConnection = connection;
            state.seedFingerprints.clear();
            await bindAgents(state, snapshotAgents);
            state.status = "ready";
            return true;
          }
          if (admissionStopped) return true;
          const samePendingConnection = state.pendingLexicalConnection
            ? state.pendingLexicalConnection === publicSignature
            : metadata?.connection === publicSignature;
          const embedOnlyResume =
            !params.createStore &&
            state.usable &&
            samePendingConnection &&
            metadata?.ready === false &&
            metadata.lexicalReady === true &&
            metadata.signature === signature &&
            !state.forceEmbeddingRebuild &&
            !nativeVectorMigrationNeeded(state);
          if (!embedOnlyResume) {
            // Claim the sources before touching docs so a failed update cannot
            // make the same fingerprint available to a conflicting writer.
            writeSnapshotMetadata(state.root, {
              signature,
              connection: publicSignature,
              ready: false,
              lexicalReady: false,
              agents: persistedAgents,
            });
            state.publishedSkills = snapshotAgents;
            await writeSkillSnapshot({
              docsRoot: state.docsRoot,
              skills,
            });
            if (admissionStopped) return true;
          } else {
            state.publishedSkills = snapshotAgents;
          }
          phase = "store-open";
          const lease = params.createStore
            ? await acquireStore(state)
            : undefined;
          if (params.createStore && !lease) {
            if (!admissionStopped)
              throw (
                state.lastRefreshError ?? new Error("QMD store unavailable")
              );
            return true;
          }
          let writer: QMDStore | undefined;
          try {
            if (admissionStopped) return true;
            let lexicalGeneration =
              embedOnlyResume && metadata?.lexicalGeneration
                ? metadata.lexicalGeneration
                : randomUUID();
            if (!embedOnlyResume) {
              phase = "update";
              if (lease) {
                // Injected stores own their update behavior and may not be file-backed.
                await lease.store.update();
              } else {
                const seedSources =
                  !state.forceEmbeddingRebuild &&
                  !metadata?.ready &&
                  settings.models.embed_api_url &&
                  settings.models.embed_api_model
                    ? await acquireSeedSources(
                        state.fingerprint,
                        state.seedFingerprints,
                      )
                    : { paths: [], releaseAll: () => undefined };
                try {
                  if (admissionStopped) return true;
                  await updateIndexInWorker(
                    {
                      dbPath: state.databasePath,
                      collections: skillSnapshotCollections(state.docsRoot),
                      ...(seedSources.paths.length > 0 &&
                      settings.models.embed_api_url &&
                      settings.models.embed_api_model
                        ? {
                            vectorSeed: {
                              sourceDbPaths: seedSources.paths,
                              embedding: {
                                baseUrl: settings.models.embed_api_url,
                                model: settings.models.embed_api_model,
                                ...(settings.models.embed_dimension !==
                                undefined
                                  ? {
                                      dimension:
                                        settings.models.embed_dimension,
                                    }
                                  : {}),
                              },
                            },
                          }
                        : {}),
                    },
                    { shutdownSignal: refreshSignal },
                  );
                } catch (error) {
                  state.usable = false;
                  state.pendingLexicalConnection = undefined;
                  throw error;
                } finally {
                  seedSources.releaseAll();
                  // QMD clears process-local caches and fences in-flight fills.
                  state.store?.internal.clearCache();
                }
              }
              if (admissionStopped) return true;
              if (
                !lease &&
                settings.signature !== storeConnection().signature
              ) {
                state.revision++;
                return true;
              }
              lexicalGeneration = randomUUID();
            }
            phase = "store-open";
            const store =
              lease?.store ??
              (writer = await openConfiguredStore(state, settings));
            if (admissionStopped) return true;
            phase = "mapping";
            if (!embedOnlyResume) {
              writeSnapshotMetadata(state.root, {
                signature,
                connection: publicSignature,
                ready: false,
                lexicalReady: true,
                lexicalGeneration,
                agents: persistedAgents,
              });
              state.pendingLexicalConnection = publicSignature;
            }
            state.usable = true;
            await bindAgents(state, snapshotAgents);
            state.status = "ready";
            if (admissionStopped) return true;
            phase = "embed";
            // Record exact embed-time title provenance for newly embedded
            // hashes so future incremental seeding never reuses a stale title
            // across in-place edits of duplicate-content files.
            const titlePlan = !lease
              ? prepareEmbeddingTitleProvenance(store, {
                  force: state.forceEmbeddingRebuild,
                })
              : undefined;
            // Closing the writer aborts QMD's internal provider closeController
            // so in-flight HTTP embedding requests interrupt on shutdown/disposal.
            const embedAbortListener =
              writer &&
              addAbortListener(refreshSignal, () => {
                void writer?.close().catch(() => undefined);
              });
            let embedResult: Awaited<ReturnType<QMDStore["embed"]>>;
            let embedThrew = false;
            try {
              embedResult = await store.embed(
                state.forceEmbeddingRebuild ? { force: true } : undefined,
              );
            } catch (error) {
              embedThrew = true;
              throw error;
            } finally {
              embedAbortListener?.[Symbol.dispose]();
              if (titlePlan && !admissionStopped && !refreshSignal.aborted) {
                try {
                  recordEmbeddingTitleProvenance(store, titlePlan, {
                    threw: embedThrew,
                  });
                } catch {
                  // Fail-closed: omitting provenance only declines future reuse.
                }
              }
            }
            if (admissionStopped) return true;
            state.forceEmbeddingRebuild = false;
            phase = "status";
            const status = await store.getStatus();
            if (admissionStopped) return true;
            if (!lease && settings.signature !== storeConnection().signature) {
              state.revision++;
              return true;
            }
            state.needsEmbedding = status.needsEmbedding;
            if (embedResult.errors > 0 || status.needsEmbedding > 0) {
              failed = true;
              recordRefreshProblem(
                state,
                Object.assign(new Error("qmd skill embedding incomplete"), {
                  code: "EMBEDDING_INCOMPLETE",
                }),
                "embed",
              );
            } else {
              // Publish only a completed snapshot. Files changed mid-read
              // will have a different signature at the next check.
              writeSnapshotMetadata(state.root, {
                signature,
                connection: publicSignature,
                ready: true,
                lexicalGeneration,
                agents: persistedAgents,
              });
              state.refreshSignature = signature;
              state.publishedConnection = publicSignature;
              state.refreshedConnection = connection;
              state.pendingLexicalConnection = undefined;
              state.seedFingerprints.clear();
              resetRetryState(state);
            }
            state.status = "ready";
          } finally {
            lease?.release();
            await writer?.close();
          }
        } catch (error) {
          if (!admissionStopped) {
            failed = true;
            recordRefreshProblem(state, error, phase);
          }
        }
        return true;
      },
      { maxWaitMs: 30 * 60 * 1000, signal: refreshSignal },
    ).catch((error: unknown) => {
      if (!refreshSignal.aborted || error !== refreshSignal.reason) throw error;
    });
    if (locked === undefined && !admissionStopped) {
      failed = true;
      recordRefreshProblem(
        state,
        Object.assign(new Error("skill index refresh lock is busy"), {
          code: BUILD_LOCK_BUSY,
        }),
        "build-lock",
      );
    }
    return !failed;
  }

  async function reuseSnapshot(state: SharedIndexState): Promise<boolean> {
    if (!state.usable || state.consecutiveFailures) return false;
    const connection = storeConnection();
    const sameConnection = state.refreshedConnection
      ? state.refreshedConnection === connection.signature
      : state.publishedConnection === connection.publicSignature;
    if (!sameConnection) return false;
    const members = mergedAgents(state);
    // A new mapping needs a durable source claim even when it covers only
    // existing documents. Publish membership under the build lock.
    if (!sameMembers(state.publishedSkills, members)) return false;
    const skills = state.catalog && skillsForCatalog(members, state.catalog);
    if (!skills || state.refreshSignature !== (await snapshotSignature(skills)))
      return false;
    if (nativeVectorMigrationNeeded(state)) return false;
    state.refreshedConnection = connection.signature;
    await bindAgents(state, members);
    return true;
  }

  function startRefresh(state: SharedIndexState): Promise<void> {
    if (admissionStopped || !state.agentIds.size) return Promise.resolve();
    if (state.refreshing) return state.refreshing;
    const refreshing = runBackgroundTask(async () => {
      let revision: number;
      do {
        revision = state.revision;
        state.recheckAfterRefresh = false;
        try {
          if (await reuseSnapshot(state)) continue;
        } catch {
          // Recheck under the build lock and keep refresh error handling centralized.
        }
        const completed = await refreshIndex(state);
        if (!completed) break;
      } while (
        !admissionStopped &&
        state.agentIds.size &&
        (revision !== state.revision || state.recheckAfterRefresh)
      );
    });
    state.refreshing = refreshing;
    void refreshing.then(() => {
      if (state.refreshing === refreshing) {
        state.refreshing = undefined;
        return retireIdleStore(state);
      }
    });
    return refreshing;
  }

  function scheduleLocked(
    agentId: string,
    resolveSkills: () =>
      readonly SnapshotSkill[] | Promise<readonly SnapshotSkill[]>,
    recoveryFingerprint?: string,
  ): void {
    if (admissionStopped) return;
    const agent = agentState(agentId);
    const scheduling = runBackgroundTask(async () => {
      const requestedSkills = await resolveSkills();
      const catalog = catalogSignature(requestedSkills);
      const selected = schedulingWork.then(async () => {
        await initialization;
        if (closed || agent.scheduling !== scheduling) return;
        const { qmd } = config();
        const state = indexState(
          skillIndexFingerprint({
            embeddingModel: qmd.embedding.model,
            embeddingDimension: qmd.embedding.dimension ?? 1536,
            catalog,
          }),
        );
        state.catalog = catalog;
        const previous =
          agent.expectedFingerprint && indexes.get(agent.expectedFingerprint);
        if (previous && previous !== state) {
          state.seedFingerprints.add(previous.fingerprint);
          previous.agentIds.delete(agentId);
          previous.skillsByAgent.delete(agentId);
          previous.revision++;
          void retireIdleStore(previous);
        }
        if (agent.fingerprint && agent.fingerprint !== state.fingerprint) {
          state.seedFingerprints.add(agent.fingerprint);
          agent.fingerprint = undefined;
          agent.allowedSkillNames.clear();
        }
        const existingSkills = state.skillsByAgent.get(agentId);
        const alreadyMember = state.agentIds.has(agentId);
        const unchangedSkills = sameSnapshotSkills(
          existingSkills,
          requestedSkills,
        );
        const canonicalSkills =
          alreadyMember && unchangedSkills && existingSkills
            ? existingSkills
            : requestedSkills;
        agent.expectedFingerprint = state.fingerprint;
        agent.requestedSkills = canonicalSkills;
        referenceStore(state, agentId);
        state.skillsByAgent.set(agentId, canonicalSkills);
        // Avoid bumping revision for unchanged periodic refreshes while a build
        // is already in flight, so startRefresh does not loop redundantly, while
        // coalescing a single post-success freshness check so in-flight body or
        // reference edits are never dropped even with periodic polling disabled.
        if (!alreadyMember || !unchangedSkills || !state.refreshing) {
          state.revision++;
        } else {
          state.recheckAfterRefresh = true;
        }
        return state;
      });
      schedulingWork = selected.catch(() => undefined);
      const state = await selected;
      if (!state || closed || !state.agentIds.size) return;
      if (now() < state.nextRetryAtMs) {
        armRetry(state);
        return;
      }
      // Do not await startRefresh inside scheduleLocked's background call:
      // startRefresh already owns its own background context and close() drains
      // state.refreshing directly, preventing repeated ticks from stacking refs.
      void startRefresh(state);
    });
    agent.scheduling = scheduling;
    agent.recoveryFingerprint = recoveryFingerprint;
    void scheduling.finally(() => {
      if (agent.scheduling === scheduling) {
        agent.scheduling = undefined;
        agent.recoveryFingerprint = undefined;
      }
    });
  }

  function stopAdmission(): void {
    admissionStopped = true;
    refreshController.abort();
    for (const state of indexes.values()) {
      clearRetryTimer(state);
      clearRetirementRetry(state);
    }
  }

  return {
    stopAdmission,
    schedule(agentId, input) {
      if (params.readOnly) return;
      scheduleLocked(normalizeAgentId(agentId), () =>
        resolveSnapshotSkills(input.skills),
      );
    },
    async search({
      agentId,
      query,
      limit,
      includeEvidence,
      visibleSkills,
      expansionContext,
    }) {
      if (admissionStopped) return;
      await initialization;
      if (closed) return;
      const normalizedAgentId = normalizeAgentId(agentId);
      let lease: Awaited<ReturnType<typeof acquireStore>>;
      try {
        // A published mapping can lag behind a newly changed local catalog.
        const { qmd, skills } = config();
        const visibleSnapshot =
          visibleSkills && (await resolveSnapshotSkills(visibleSkills));
        const expected =
          visibleSnapshot &&
          skillIndexFingerprint({
            embeddingModel: qmd.embedding.model,
            embeddingDimension: qmd.embedding.dimension ?? 1536,
            catalog: catalogSignature(visibleSnapshot),
          });
        const discovery = params.readOnly
          ? await acquireDiscovery(normalizedAgentId)
          : undefined;
        const agent = agents.get(normalizedAgentId);
        const state = params.readOnly
          ? discovery?.state
          : agent?.fingerprint
            ? indexes.get(agent.fingerprint)
            : undefined;
        lease = discovery?.lease;
        if (
          !state ||
          !state.usable ||
          (expected && state.fingerprint !== expected)
        ) {
          if (
            !closed &&
            !params.readOnly &&
            agent &&
            visibleSnapshot &&
            expected
          ) {
            const knownFingerprint =
              agent.fingerprint ?? agent.expectedFingerprint;
            if (
              knownFingerprint &&
              knownFingerprint !== expected &&
              agent.recoveryFingerprint !== expected
            ) {
              scheduleLocked(
                normalizedAgentId,
                () => visibleSnapshot,
                expected,
              );
            }
          }
          return;
        }
        const allowedSkillNames =
          discovery?.names ?? new Set(agent?.allowedSkillNames);
        lease ??= await acquireStore(state);
        if (!lease) return;
        const activeStore = lease.store;

        const collectionWeights = skills?.search?.collectionWeights ?? {
          meta: 3,
          body: 2,
          references: 1,
        };
        const namesBySegment = new Map(
          [...allowedSkillNames].map((name) => [
            snapshotSkillSegment(name),
            name,
          ]),
        );
        const candidateLimit = Math.max(limit, DEFAULT_CANDIDATE_LIMIT);
        const collections = [
          { name: META_COLLECTION, weight: collectionWeights.meta },
          { name: BODY_COLLECTION, weight: collectionWeights.body },
          { name: REFS_COLLECTION, weight: collectionWeights.references },
        ];

        const collectionResults = await Promise.allSettled(
          collections.map(async (collection) => {
            const results = await activeStore.search({
              query,
              collection: collection.name,
              limit: candidateLimit,
              candidateLimit,
              rerank: false,
              includeHyde: false,
              minScore: 0,
              explain: true,
              ...(expansionContext === undefined ? {} : { expansionContext }),
            });
            const ranked = parseStoreHits({
              results: results as Array<{
                filepath?: string;
                file?: string;
                body?: string;
                score: number;
                explain?: unknown;
              }>,
              collection: collection.name,
              docsRoot: state.docsRoot,
              namesBySegment,
            }).sort((left, right) => {
              if (right.score !== left.score) return right.score - left.score;
              return hitId(left).localeCompare(hitId(right));
            });
            return { collection, ranked };
          }),
        );

        const collectionHits = collectionResults.map((result) => {
          if (result.status === "rejected") throw result.reason;
          return result.value;
        });
        const fused = weightedReciprocalRankFusion({
          lists: collectionHits.map((entry) =>
            entry.ranked.map((hit) => ({ id: hitId(hit) })),
          ),
          weights: collectionHits.map((entry) => entry.collection.weight),
        });
        const hitById = new Map<string, SearchHit>();
        for (const entry of collectionHits) {
          for (const hit of entry.ranked) hitById.set(hitId(hit), hit);
        }
        const bestBySkill = new Map<
          string,
          {
            score: number;
            semanticScore?: number;
            evidence: SkillQmdEvidence[];
          }
        >();
        for (const fusedHit of fused) {
          const hit = hitById.get(fusedHit.id);
          if (!hit) continue;
          const evidence: SkillQmdEvidence = {
            collection: hit.collection,
            path: hit.path,
            score: fusedHit.score,
            ...(hit.snippet ? { snippet: hit.snippet } : {}),
            ...(hit.explain === undefined ? {} : { explain: hit.explain }),
          };
          const evidenceSemanticScore = deriveEvidenceScore(hit.explain);
          const existing = bestBySkill.get(hit.skillName);
          if (!existing) {
            bestBySkill.set(hit.skillName, {
              score: fusedHit.score,
              ...(evidenceSemanticScore === undefined
                ? {}
                : { semanticScore: evidenceSemanticScore }),
              evidence: [evidence],
            });
          } else {
            if (fusedHit.score > existing.score)
              existing.score = fusedHit.score;
            if (
              evidenceSemanticScore !== undefined &&
              (existing.semanticScore === undefined ||
                evidenceSemanticScore > existing.semanticScore)
            ) {
              existing.semanticScore = evidenceSemanticScore;
            }
            existing.evidence.push(evidence);
            existing.evidence.sort((left, right) => right.score - left.score);
            if (existing.evidence.length > MAX_EVIDENCE_PER_SKILL) {
              existing.evidence.length = MAX_EVIDENCE_PER_SKILL;
            }
          }
        }
        return [...bestBySkill.entries()]
          .map(([name, value]) => ({
            name,
            score: value.score,
            ...(value.semanticScore === undefined
              ? {}
              : { semanticScore: value.semanticScore }),
            ...(includeEvidence ? { evidence: value.evidence } : {}),
          }))
          .sort((left, right) => {
            if (right.score !== left.score) return right.score - left.score;
            return left.name.localeCompare(right.name);
          })
          .slice(0, Math.max(1, limit));
      } catch (error) {
        logger.warn(formatErrorDiagnostic("qmd skill search failed", error));
        return;
      } finally {
        lease?.release();
      }
    },
    getStatus(agentId) {
      const agent = agents.get(normalizeAgentId(agentId));
      const fingerprint = agent?.fingerprint ?? agent?.expectedFingerprint;
      if (!fingerprint) return "idle";
      const status = indexes.get(fingerprint)?.status ?? "idle";
      return status === "ready" && !agent?.fingerprint ? "building" : status;
    },
    maintenance() {
      if (admissionStopped || params.readOnly) return Promise.resolve();
      if (maintenanceWork) return maintenanceWork;
      const work = runBackgroundTask(async () => {
        await initialization;
        if (closed) return;
        for (const state of indexes.values()) {
          const retiring = retireIdleStore(state, () => {
            const activeIds = params.activeAgentIds?.()?.map(normalizeAgentId);
            return activeIds
              ? activeIds.some((id) => state.agentIds.has(id))
              : state.agentIds.size > 0;
          });
          if (retiring) await retiring;
        }
        if (closed) return;
        const result = await gc.collect({
          activeAgentKeys: () =>
            params
              .activeAgentIds?.()
              ?.map((id) => safePathSegment(normalizeAgentId(id))),
        });
        // A new schedule may have acquired a lease after collection released the lock.
        await gc.withCatalog(
          async () => {
            const missing = async (target: string) => {
              try {
                await fs.lstat(target);
                return false;
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT")
                  return true;
                throw error;
              }
            };
            for (const fingerprint of result.removedIndexes) {
              const state = indexes.get(fingerprint);
              if (
                state &&
                !state.pinning &&
                !state.releasePin &&
                !state.refreshing &&
                !state.opening &&
                (await missing(state.root))
              )
                indexes.delete(fingerprint);
            }
            for (const key of result.removedAgents) {
              if (!(await missing(path.join(mappingsRoot, `${key}.json`))))
                continue;
              for (const [id, agent] of agents) {
                if (safePathSegment(id) === key && !agent.scheduling) {
                  agents.delete(id);
                  for (const state of indexes.values()) {
                    state.agentIds.delete(id);
                    state.skillsByAgent.delete(id);
                  }
                }
              }
            }
          },
          1_000,
          "maintenance",
        );
      }).catch((error) => {
        logger.warn(
          formatErrorDiagnostic("qmd skill index maintenance skipped", error),
        );
      });
      maintenanceWork = work;
      void work.finally(() => {
        if (maintenanceWork === work) maintenanceWork = undefined;
      });
      return work;
    },
    async close() {
      stopAdmission();
      closed = true;
      await maintenanceWork;
      await initialization;
      await discoveryWork;
      await Promise.all(
        [...agents.values()]
          .map((agent) => agent.scheduling)
          .filter((value): value is Promise<void> => value !== undefined),
      );
      await Promise.all(
        [...indexes.values()]
          .map((state) => state.refreshing)
          .filter((value): value is Promise<void> => value !== undefined),
      );
      await gc.drain();
      await Promise.all(
        [...indexes.values()].map(async (state) => {
          await state.retiring;
          await state.pinning;
          await state.opening;
          await waitForOperations(state);
          const store = state.store;
          state.store = undefined;
          try {
            if (store) await store.close();
            state.releasePin?.();
            state.releasePin = undefined;
          } catch {
            /* Keep the pin when close fails: the store may still be open. */
          }
        }),
      );
      agents.clear();
      indexes.clear();
    },
  };
}
