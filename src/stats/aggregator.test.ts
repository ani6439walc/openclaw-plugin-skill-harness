import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../api.js";
import { readSkillUsageStats } from "../skills/usage-stats.js";
import {
  loadStats,
  readUsageFromStats,
  StatsAggregator,
} from "./aggregator.js";

describe("skill usage statistics", () => {
  const now = Date.parse("2026-12-12T15:30:00.000Z");
  const today = new Date(now).toISOString();
  const turn = {
    timestamps: { start: today, end: today },
    matchedSkills: ["Compose", "compose", "unused"],
    skillsUsed: [{ name: "compose", path: "/skills/compose/SKILL.md" }],
    turnKey: "turn",
  };
  const day = 86_400_000;
  let root: string;
  let file: string;
  let aggregator: StatsAggregator;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "stats-"));
    file = path.join(root, "stats.json");
    aggregator = StatsAggregator.create(root);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("counts canonical skills and deduplicates the same event across concurrent instances", async () => {
    const outcomes = await Promise.all([
      aggregator.record("session-a", turn, now),
      StatsAggregator.create(root).record("session-a", turn, now),
      StatsAggregator.create(root).record("session-b", turn, now),
    ]);
    expect(outcomes.filter(Boolean)).toHaveLength(2);
    const stats = loadStats(file, now)!;
    expect(Object.keys(stats.processedEvents)).toHaveLength(2);
    expect(readUsageFromStats(stats, now)).toEqual({
      compose: {
        usage_turns: 2,
        intent_matched_turns: 2,
        adopted_turns: 2,
        adoption_rate: 1,
        last_used_at: today,
        last_7_days_usage: 2,
      },
      unused: {
        usage_turns: 0,
        intent_matched_turns: 2,
        adopted_turns: 0,
        adoption_rate: 0,
        last_7_days_usage: 0,
      },
    });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("reads and migrates v7 totals, recent daily counts and existing deduplication receipts", async () => {
    const old = "2026-09-01T00:00:00.000Z";
    fs.writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 7,
        createdAt: old,
        updatedAt: today,
        skills: {
          compose: {
            usageTurns: 5,
            intentMatchedTurns: 10,
            adoptedTurns: 4,
            lastUsedAt: today,
            // Legacy v7 persisted fields kept to verify read compatibility.
            adoptionRate: 0.4,
            lifecycle: "active",
            needsReview: true,
          },
        },
        daily: {
          "2026-12-12": { skills: { compose: 1 }, tools: { read: 7 } },
          "2026-12-07": { skills: { compose: 2 } },
          "2026-12-05": { skills: { compose: 2 } },
        },
        routing: { old: true },
        processedEvents: { retained: today, expired: old },
      }),
    );
    expect(readUsageFromStats(loadStats(file, now)!, now).compose).toEqual({
      usage_turns: 5,
      intent_matched_turns: 10,
      adopted_turns: 4,
      adoption_rate: 0.4,
      last_used_at: today,
      last_7_days_usage: 3,
    });
    expect(await aggregator.record("session", turn, now)).toBe(true);
    const migrated = loadStats(file, now)!;
    expect(migrated.schemaVersion).toBe(8);
    expect(migrated.processedEvents).toHaveProperty("retained", today);
    expect(migrated.processedEvents).not.toHaveProperty("expired");
    expect(readUsageFromStats(migrated, now).compose).toEqual({
      usage_turns: 6,
      intent_matched_turns: 11,
      adopted_turns: 5,
      adoption_rate: 5 / 11,
      last_used_at: today,
      last_7_days_usage: 4,
    });
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).not.toHaveProperty(
      "daily",
    );
  });

  it("preserves existing invalid files byte-for-byte", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    for (const content of [
      "{broken",
      '{"schemaVersion":9}',
      '{"schemaVersion":7,"skills":{}}',
    ]) {
      fs.writeFileSync(file, content);
      expect(await aggregator.record("session", turn, now)).toBe(false);
      expect(fs.readFileSync(file, "utf8")).toBe(content);
    }
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it("records manual skill loads and expires recent counts without losing cumulative totals", async () => {
    const manualTurn = { ...turn, matchedSkills: undefined };
    expect(await aggregator.record("session", manualTurn, now)).toBe(true);
    const persisted = loadStats(file, now)!;
    expect(
      readUsageFromStats(persisted, now + 7 * day).compose.last_7_days_usage,
    ).toBe(0);
    expect(readUsageFromStats(persisted, now + 90 * day).compose).toEqual({
      usage_turns: 1,
      intent_matched_turns: 0,
      adopted_turns: 0,
      adoption_rate: 0,
      last_used_at: today,
      last_7_days_usage: 0,
    });
  });

  it("refreshes cached tool statistics after atomic replacement", async () => {
    const pluginRoot = path.join(root, "plugins", "skill-harness");
    const writer = StatsAggregator.create(pluginRoot);
    const params = {
      api: { runtime: { state: { resolveStateDir: () => root } } },
      agentId: "main",
      nowMs: now,
    } as Parameters<typeof readSkillUsageStats>[0];
    await writer.record("one", turn, now);
    expect((await readSkillUsageStats(params)).compose.usage_turns).toBe(1);
    await writer.record("two", turn, now);
    expect((await readSkillUsageStats(params)).compose.usage_turns).toBe(2);
  });
});
