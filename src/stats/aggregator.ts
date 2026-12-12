import { z } from "zod";
import { logger } from "../api.js";
import { PROCESSED_EVENTS_RETENTION_DAYS } from "../constants.js";
import {
  readJsonFile,
  statsPath,
  withFileLock,
  writeJsonAtomic,
} from "../file-utils.js";
import { canonicalIdentity } from "../normalize.js";
import { resolveTurnEventId, type SessionState } from "../session/index.js";
import type { SkillUsageStats } from "../skills/types.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const count = z.number().int().nonnegative();
const countMap = z.record(z.string(), count);
const skillTotals = z.object({
  usageTurns: count,
  intentMatchedTurns: count,
  adoptedTurns: count,
  lastUsedAt: z.iso.datetime().optional(),
});
const commonFields = {
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  processedEvents: z.record(z.string(), z.iso.datetime()),
};
const legacyStatsSchema = z.object({
  ...commonFields,
  schemaVersion: z.literal(7),
  skills: z.record(z.string(), skillTotals),
  daily: z.record(z.iso.date(), z.object({ skills: countMap })),
});
const statsSchema = z.strictObject({
  ...commonFields,
  schemaVersion: z.literal(8),
  skills: z.record(
    z.string(),
    skillTotals.strict().extend({
      recentUsage: z.record(z.iso.date(), count),
    }),
  ),
});
type Stats = z.infer<typeof statsSchema>;

function dateKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function recentCutoff(nowMs: number): string {
  return dateKey(nowMs - 6 * DAY_MS);
}

export function loadStats(file: string, nowMs: number): Stats | undefined {
  let raw: unknown;
  try {
    raw = readJsonFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const current = statsSchema.safeParse(raw);
  if (current.success) return current.data;

  const { skills, daily, ...legacy } = legacyStatsSchema.parse(raw);
  const migrated: Stats["skills"] = Object.create(null);
  for (const [name, totals] of Object.entries(skills)) {
    migrated[name] = { ...totals, recentUsage: Object.create(null) };
  }
  const cutoff = recentCutoff(nowMs);
  for (const [date, bucket] of Object.entries(daily)) {
    if (date < cutoff || date > dateKey(nowMs)) continue;
    for (const [name, usage] of Object.entries(bucket.skills)) {
      if (migrated[name]) migrated[name].recentUsage[date] = usage;
    }
  }
  return { ...legacy, schemaVersion: 8, skills: migrated };
}

export function readUsageFromStats(
  stats: Stats,
  nowMs: number,
): Record<string, SkillUsageStats> {
  const firstDate = recentCutoff(nowMs);
  const lastDate = dateKey(nowMs);
  return Object.fromEntries(
    Object.entries(stats.skills).map(([name, skill]) => {
      const { usageTurns, intentMatchedTurns, adoptedTurns, lastUsedAt } =
        skill;
      const adoption = intentMatchedTurns
        ? adoptedTurns / intentMatchedTurns
        : 0;
      const age = lastUsedAt ? nowMs - Date.parse(lastUsedAt) : 0;
      const lifecycle = !lastUsedAt
        ? "never-used"
        : age >= 90 * DAY_MS
          ? "archive"
          : age >= 30 * DAY_MS
            ? "stale"
            : "active";
      return [
        name,
        {
          usage_turns: usageTurns,
          intent_matched_turns: intentMatchedTurns,
          adopted_turns: adoptedTurns,
          adoption_rate: adoption,
          ...(lastUsedAt ? { last_used_at: lastUsedAt } : {}),
          last_7_days_usage: Object.entries(skill.recentUsage).reduce(
            (sum, [date, usage]) =>
              date >= firstDate && date <= lastDate ? sum + usage : sum,
            0,
          ),
          lifecycle,
          needs_review: intentMatchedTurns >= 5 && adoption < 0.7,
        },
      ];
    }),
  );
}

export class StatsAggregator {
  private constructor(private readonly file: string) {}

  static create(pluginRoot: string): StatsAggregator {
    return new StatsAggregator(statsPath(pluginRoot));
  }

  listProcessedEventIds(): Set<string> {
    try {
      return new Set(
        Object.keys(loadStats(this.file, Date.now())?.processedEvents ?? {}),
      );
    } catch {
      logger.warn("failed to read processed stats events");
      return new Set();
    }
  }

  async record(
    sessionId: string,
    state: SessionState,
    nowMs = Date.now(),
  ): Promise<boolean> {
    const matched = new Set(
      (state.matchedSkills ?? state.intent?.intentMatchedSkills ?? [])
        .map(canonicalIdentity)
        .filter(Boolean),
    );
    const loaded = new Set(
      state.skillsUsed
        ?.map(({ name }) => canonicalIdentity(name))
        .filter(Boolean),
    );
    if (
      !state.timestamps?.start ||
      (!loaded.size &&
        state.matchedSkills === undefined &&
        !state.intent?.result)
    )
      return false;
    const eventId = resolveTurnEventId(sessionId, state);
    if (!eventId) return false;
    try {
      const result = await withFileLock(this.file, async () => {
        const now = new Date(nowMs).toISOString();
        const eventTime = new Date(
          state.timestamps?.end ?? nowMs,
        ).toISOString();
        const date = eventTime.slice(0, 10);
        const stats: Stats = loadStats(this.file, nowMs) ?? {
          schemaVersion: 8,
          createdAt: now,
          updatedAt: now,
          skills: {},
          processedEvents: {},
        };
        if (Object.hasOwn(stats.processedEvents, eventId)) return false;
        stats.updatedAt = now;
        stats.processedEvents[eventId] = now;
        for (const [id, timestamp] of Object.entries(stats.processedEvents)) {
          if (
            Date.parse(timestamp) <
            nowMs - PROCESSED_EVENTS_RETENTION_DAYS * DAY_MS
          )
            delete stats.processedEvents[id];
        }

        const cutoff = recentCutoff(nowMs);
        const today = dateKey(nowMs);
        const skills = new Map(Object.entries(stats.skills));
        for (const name of new Set([...matched, ...loaded])) {
          const skill = skills.get(name) ?? {
            usageTurns: 0,
            intentMatchedTurns: 0,
            adoptedTurns: 0,
            recentUsage: {},
          };
          if (loaded.has(name)) {
            skill.usageTurns++;
            if (!skill.lastUsedAt || skill.lastUsedAt < eventTime)
              skill.lastUsedAt = eventTime;
            if (date >= cutoff && date <= today) {
              skill.recentUsage[date] = (skill.recentUsage[date] ?? 0) + 1;
            }
          }
          if (matched.has(name)) {
            skill.intentMatchedTurns++;
            if (loaded.has(name)) skill.adoptedTurns++;
          }
          skills.set(name, skill);
        }
        for (const skill of skills.values()) {
          for (const date of Object.keys(skill.recentUsage)) {
            if (date < cutoff || date > today) delete skill.recentUsage[date];
          }
        }
        stats.skills = Object.fromEntries(skills);
        writeJsonAtomic(this.file, stats, { mode: 0o600 });
        return true;
      });
      if (result === undefined)
        logger.warn("failed to acquire stats file lock");
      return result ?? false;
    } catch {
      logger.warn("failed to update stats file; preserved existing data");
      return false;
    }
  }
}
