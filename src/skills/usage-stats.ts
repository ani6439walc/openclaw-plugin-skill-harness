import { stat } from "node:fs/promises";
import { canonicalIdentity } from "../normalize.js";
import { logger } from "../api.js";
import {
  resolvePluginDataRoot,
  resolveStateDirFromApi,
  statsPath,
} from "../file-utils.js";
import { loadStats, readUsageFromStats } from "../stats/aggregator.js";
import type { SkillResolutionParams, SkillUsageStats } from "./types.js";

const DEFAULT_USAGE_STATS: SkillUsageStats = {
  usage_turns: 0,
  intent_matched_turns: 0,
  adopted_turns: 0,
  adoption_rate: 0,
  last_7_days_usage: 0,
  lifecycle: "never-used",
  needs_review: false,
};

const statsCache = new Map<
  string,
  {
    mtimeMs: number;
    size: number;
    stats: NonNullable<ReturnType<typeof loadStats>>;
  }
>();

export async function readSkillUsageStats(
  params: SkillResolutionParams,
): Promise<Record<string, SkillUsageStats>> {
  const file = statsPath(
    resolvePluginDataRoot(resolveStateDirFromApi(params.api), "skill-harness"),
  );
  try {
    const { mtimeMs, size } = await stat(file);
    const nowMs = params.nowMs ?? Date.now();
    const cached = statsCache.get(file);
    if (cached?.mtimeMs === mtimeMs && cached.size === size) {
      return readUsageFromStats(cached.stats, nowMs);
    }
    const stats = loadStats(file, nowMs);
    if (!stats) return {};
    statsCache.delete(file);
    statsCache.set(file, { mtimeMs, size, stats });
    if (statsCache.size > 16) {
      const oldest = statsCache.keys().next();
      if (!oldest.done) statsCache.delete(oldest.value);
    }
    return readUsageFromStats(stats, nowMs);
  } catch (error) {
    statsCache.delete(file);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      logger.warn("failed to read skill usage stats");
    return {};
  }
}

export function skillUsageStatsForName(
  stats: Record<string, SkillUsageStats>,
  skillName: string,
): SkillUsageStats {
  const name = canonicalIdentity(skillName);
  return Object.hasOwn(stats, name) ? stats[name] : { ...DEFAULT_USAGE_STATS };
}
