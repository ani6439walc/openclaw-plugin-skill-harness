import { promises as fs } from "node:fs";
import type { Dirent, Stats } from "node:fs";
import path from "node:path";
import { parseInertYamlFrontmatter } from "./frontmatter.js";
import { logger } from "../api.js";
import {
  formatErrorDiagnostic,
  safeErrorClassification,
} from "../error-diagnostics.js";
import { resolveStateDirFromApi } from "../file-utils.js";
import {
  DEFAULT_SKILL_INDEX_CACHE_TTL_MS,
  resolveSkillIndexCacheTtlMs,
  resolveSkillRoots,
} from "./roots.js";
import { resolveConfinedFile } from "./paths.js";
import { skillSourcePriority } from "./types.js";
import type {
  AvailableSkill,
  SkillResolutionParams,
  SkillUsageStats,
} from "./types.js";
import { readSkillUsageStats, skillUsageStatsForName } from "./usage-stats.js";

const SKILL_INDEX_MAX_DEPTH = 32;
const loggedDuplicateSkills = new Set<string>();

export function resetDuplicateSkillWarningCache(): void {
  loggedDuplicateSkills.clear();
}

interface CachedSkillIndex {
  expiresAtMs: number;
  index: Map<string, AvailableSkill>;
}

interface SkillIndexScan {
  index: Map<string, AvailableSkill>;
  complete: boolean;
}

type SkillScanReadError = (error: unknown) => void;

interface SkillIndexOptions {
  disabledSkillNames?: ReadonlySet<string>;
  source?: AvailableSkill["source"];
}

const skillIndexCache = new Map<string, CachedSkillIndex>();

export function clearSkillIndexCache(): void {
  skillIndexCache.clear();
  skillFileCache.clear();
  resetDuplicateSkillWarningCache();
}

function sweepExpiredSkillIndexes(nowMs: number): void {
  for (const [cacheKey, cached] of skillIndexCache) {
    if (cached.expiresAtMs <= nowMs) {
      skillIndexCache.delete(cacheKey);
    }
  }
}

function isMissingPathError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function fallbackDescription(content: string): string {
  const paragraph = content
    .split(/\n\s*\n/)
    .map((part) => part.replace(/^#+\s*/gm, "").trim())
    .find(Boolean);
  return paragraph ?? "";
}

const skillFileCache = new Map<
  string,
  {
    size: number;
    mtimeMs: number;
    data: Omit<AvailableSkill, "location" | "source">;
  }
>();

async function readSkillFile(
  filePath: string,
  source: AvailableSkill["source"],
  onReadError: SkillScanReadError,
): Promise<AvailableSkill | undefined> {
  try {
    const resolvedFilePath = await resolveConfinedFile(
      path.dirname(filePath),
      filePath,
      undefined,
      onReadError,
    );
    if (!resolvedFilePath) return;
    const { size, mtimeMs } = await fs.stat(resolvedFilePath);
    // Preserve directory-derived names if two aliases point at a nameless file.
    const key = JSON.stringify([
      resolvedFilePath,
      path.basename(path.dirname(filePath)),
    ]);
    const cached = skillFileCache.get(key);
    if (cached?.size === size && cached.mtimeMs === mtimeMs) {
      return { ...cached.data, location: filePath, source };
    }
    const content = await fs.readFile(resolvedFilePath, "utf8");
    let parsed: ReturnType<typeof parseInertYamlFrontmatter>;
    try {
      parsed = parseInertYamlFrontmatter(content);
    } catch (error) {
      logger.warn(
        formatErrorDiagnostic("failed to parse skill metadata", error),
      );
      return;
    }
    const name =
      typeof parsed.data.name === "string"
        ? parsed.data.name.trim()
        : path.basename(path.dirname(filePath));
    if (!name) return;
    const description =
      typeof parsed.data.description === "string"
        ? parsed.data.description.trim()
        : fallbackDescription(parsed.content);
    skillFileCache.delete(key);
    skillFileCache.set(key, { size, mtimeMs, data: { name, description } });
    if (skillFileCache.size > 4096) {
      const oldest = skillFileCache.keys().next();
      if (!oldest.done) skillFileCache.delete(oldest.value);
    }
    return { name, description, location: filePath, source };
  } catch (error) {
    onReadError(error);
    return;
  }
}

async function readEntryStat(
  entryPath: string,
  onReadError: SkillScanReadError,
): Promise<Stats | undefined> {
  try {
    return await fs.stat(entryPath);
  } catch (error) {
    onReadError(error);
    return;
  }
}

async function isSkillFileEntry(
  dir: string,
  entry: Dirent,
  onReadError: SkillScanReadError,
): Promise<boolean> {
  if (entry.name !== "SKILL.md") return false;
  if (entry.isFile()) return true;
  if (!entry.isSymbolicLink()) return false;
  return (
    (await readEntryStat(path.join(dir, entry.name), onReadError))?.isFile() ??
    false
  );
}

async function resolveChildDirectory(
  dir: string,
  entry: Dirent,
  onReadError: SkillScanReadError,
): Promise<string | undefined> {
  const entryPath = path.join(dir, entry.name);
  if (entry.isDirectory()) return entryPath;
  if (!entry.isSymbolicLink()) return;
  return (await readEntryStat(entryPath, onReadError))?.isDirectory()
    ? entryPath
    : undefined;
}

type DisabledBundledSkillPolicy =
  { resolved: true; names: Set<string> } | { resolved: false };

async function resolveDisabledBundledSkillPolicy(
  stateDir: string,
  config?: unknown,
): Promise<DisabledBundledSkillPolicy> {
  const configPath = path.join(stateDir, "openclaw.json");
  let phase = "read-policy";
  try {
    let parsed = config;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      const content = await fs.readFile(configPath, "utf-8");
      phase = "parse-policy";
      parsed = JSON.parse(content);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { resolved: false };
    }
    const skills = (parsed as { skills?: unknown }).skills;
    if (skills === undefined) return { resolved: true, names: new Set() };
    if (!skills || typeof skills !== "object" || Array.isArray(skills)) {
      return { resolved: false };
    }
    const entries = (skills as { entries?: unknown }).entries;
    if (entries === undefined) return { resolved: true, names: new Set() };
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
      return { resolved: false };
    }

    const disabled = new Set<string>();
    for (const [name, entry] of Object.entries(entries)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return { resolved: false };
      }
      const enabled = (entry as { enabled?: unknown }).enabled;
      if (enabled !== undefined && typeof enabled !== "boolean") {
        return { resolved: false };
      }
      if (enabled === false) {
        disabled.add(name.toLowerCase());
      }
    }
    return { resolved: true, names: disabled };
  } catch (err) {
    if (isMissingPathError(err)) {
      return { resolved: true, names: new Set() };
    }
    logger.warn(
      `failed to read OpenClaw skill entry configuration ${JSON.stringify({
        rootCategory: "configuration",
        phase,
        ...safeErrorClassification(err),
      })}`,
    );
    return { resolved: false };
  }
}

export async function readDisabledBundledSkillNames(
  stateDir: string,
): Promise<Set<string>> {
  const policy = await resolveDisabledBundledSkillPolicy(stateDir);
  return policy.resolved ? policy.names : new Set();
}

async function buildSkillIndex(
  root: string,
  options: SkillIndexOptions = {},
): Promise<SkillIndexScan> {
  const index = new Map<string, AvailableSkill>();
  const visitedDirs = new Set<string>();
  const disabledSkillNames = options.disabledSkillNames ?? new Set<string>();
  let complete = true;

  function onReadError(error: unknown): void {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    // Optional roots and broken or cyclic links are expected to be absent.
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return;
    complete = false;
    logger.warn(formatErrorDiagnostic("failed to scan skill inventory", error));
  }

  async function visit(dir: string, depth = 0): Promise<void> {
    if (depth > SKILL_INDEX_MAX_DEPTH) return;

    let realDir: string;
    try {
      realDir = await fs.realpath(dir);
    } catch (error) {
      onReadError(error);
      return;
    }
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);

    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      onReadError(error);
      return;
    }

    const skillFileEntry = entries.find((entry) => entry.name === "SKILL.md");
    if (
      skillFileEntry &&
      (await isSkillFileEntry(dir, skillFileEntry, onReadError))
    ) {
      const skill = await readSkillFile(
        path.join(dir, "SKILL.md"),
        options.source,
        onReadError,
      );
      const key = skill?.name.toLowerCase();
      if (skill && key && !disabledSkillNames.has(key)) {
        const keptSkill = index.get(key);
        if (keptSkill) {
          const dedupeKey = `${root}:${skill.location}:${key}`;
          if (!loggedDuplicateSkills.has(dedupeKey)) {
            loggedDuplicateSkills.add(dedupeKey);
            if (loggedDuplicateSkills.size > 1024) {
              const oldest = loggedDuplicateSkills.values().next();
              if (!oldest.done) loggedDuplicateSkills.delete(oldest.value);
            }
            logger.warn(
              `duplicate skill name ignored while indexing skills ${JSON.stringify({ reason: "duplicate-name" })}`,
            );
          }
        } else {
          index.set(key, skill);
        }
      }
    }

    const childDirs: string[] = [];
    for (const entry of entries) {
      if (disabledSkillNames.has(entry.name.toLowerCase())) continue;
      // Workshop keeps prior versions under .archive. Indexing them first
      // (depth-first, name order) shadows the live skill of the same name.
      if (entry.name === ".archive") continue;
      const childDir = await resolveChildDirectory(dir, entry, onReadError);
      if (childDir) childDirs.push(childDir);
    }
    childDirs.sort((left, right) => left.localeCompare(right));

    for (const childDir of childDirs) {
      await visit(childDir, depth + 1);
    }
  }

  await visit(root);
  return { index, complete };
}

async function getCachedSkillIndex(
  root: string,
  options: { cacheTtlMs?: number; nowMs?: number } & SkillIndexOptions = {},
): Promise<SkillIndexScan> {
  const nowMs = options.nowMs ?? Date.now();
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_SKILL_INDEX_CACHE_TTL_MS;
  const disabledCacheKey = options.disabledSkillNames
    ? [...options.disabledSkillNames].sort().join(",")
    : "";
  const cacheKey = `${root}\0${options.source ?? ""}\0${disabledCacheKey}\0${cacheTtlMs}`;
  sweepExpiredSkillIndexes(nowMs);

  const cached = skillIndexCache.get(cacheKey);
  if (cached) {
    skillIndexCache.delete(cacheKey);
    skillIndexCache.set(cacheKey, cached);
    return { index: cached.index, complete: true };
  }

  const scan = await buildSkillIndex(root, {
    disabledSkillNames: options.disabledSkillNames,
    source: options.source,
  });
  if (scan.complete && cacheTtlMs > 0) {
    skillIndexCache.set(cacheKey, {
      expiresAtMs: nowMs + cacheTtlMs,
      index: scan.index,
    });
  }
  return scan;
}

async function listSkillIndexes(
  params: SkillResolutionParams,
): Promise<SkillIndexScan[]> {
  const stateDir = resolveStateDirFromApi(params.api, process.env);
  const config = params.api.config;
  const cacheTtlMs = params.cacheTtlMs ?? resolveSkillIndexCacheTtlMs(config);
  const indexes: SkillIndexScan[] = [];
  for (const root of resolveSkillRoots(params)) {
    const policy =
      root.source === "bundled"
        ? await resolveDisabledBundledSkillPolicy(stateDir, config)
        : undefined;
    indexes.push(
      await getCachedSkillIndex(root.path, {
        cacheTtlMs,
        disabledSkillNames: policy?.resolved ? policy.names : undefined,
        nowMs: params.nowMs,
        source: root.source,
      }),
    );
  }
  return indexes;
}

function stripToolOnlyFields(skill: AvailableSkill): AvailableSkill {
  const { source: _source, ...visible } = skill;
  return visible;
}

function normalizeSkillNames(names: readonly unknown[] | undefined): string[] {
  if (!names) return [];
  return names
    .filter((name): name is string => typeof name === "string")
    .map((name) => name.trim())
    .filter(Boolean);
}

function uniqueSkillNames(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const name of names) {
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(name);
  }
  return unique;
}

type SkillInventoryParams = SkillResolutionParams & {
  source?: AvailableSkill["source"];
  usageStats?: Record<string, SkillUsageStats>;
};

export async function scanAvailableSkills(
  params: SkillInventoryParams,
): Promise<{ skills: AvailableSkill[]; complete: boolean }> {
  const source = params.source?.trim().toLowerCase();
  const usageStats = params.usageStats ?? (await readSkillUsageStats(params));
  const skills: AvailableSkill[] = [];
  const seen = new Set<string>();

  const scans = await listSkillIndexes(params);
  for (const { index } of scans) {
    for (const skill of index.values()) {
      const key = skill.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (source && skill.source?.toLowerCase() !== source) {
        continue;
      }
      skills.push(skill);
    }
  }
  skills.sort((left, right) => {
    const sourceComparison =
      skillSourcePriority(left.source) - skillSourcePriority(right.source);
    if (sourceComparison !== 0) return sourceComparison;
    const usageComparison =
      skillUsageStatsForName(usageStats, right.name).usage_turns -
      skillUsageStatsForName(usageStats, left.name).usage_turns;
    if (usageComparison !== 0) return usageComparison;
    return left.name.localeCompare(right.name);
  });
  return {
    skills,
    complete:
      params.nativeBundledSkillsDir !== null &&
      scans.every((scan) => scan.complete),
  };
}

export async function listAvailableSkills(
  params: SkillInventoryParams,
): Promise<AvailableSkill[]> {
  return (await scanAvailableSkills(params)).skills;
}

export async function findAvailableSkill(
  params: SkillResolutionParams & { name: string },
): Promise<AvailableSkill | undefined> {
  const normalizedName = params.name.trim().toLowerCase();
  if (!normalizedName) return;
  for (const { index } of await listSkillIndexes(params)) {
    const skill = index.get(normalizedName);
    if (skill) {
      return skill;
    }
  }
}

export async function resolveAvailableSkills(
  params: SkillResolutionParams & {
    skillNames?: readonly string[];
  },
): Promise<AvailableSkill[]> {
  const names = uniqueSkillNames(normalizeSkillNames(params.skillNames));
  if (names.length === 0) return [];

  const indexes = await listSkillIndexes(params);
  const skills: AvailableSkill[] = [];
  for (const name of names) {
    const normalizedName = name.toLowerCase();
    for (const { index } of indexes) {
      const skill = index.get(normalizedName);
      if (!skill) continue;
      skills.push(stripToolOnlyFields(skill));
      break;
    }
  }
  return skills;
}
