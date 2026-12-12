import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { logger, setApiLogger, resetApiLogger } from "../api.js";
import {
  findAvailableSkill,
  listAvailableSkills,
  resetDuplicateSkillWarningCache,
  resolveAvailableSkills,
} from "./indexer.js";
import type { OpenClawPluginApi } from "../api.js";
import type { IntentCatalogEntry } from "../types.js";

function writeSkillAt(dir: string, name: string, description: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`,
  );
}

function writeStats(
  stateDir: string,
  skills: Record<string, { usageTurns: number }>,
): void {
  const statsFile = path.join(
    stateDir,
    "plugins",
    "skill-harness",
    "stats.json",
  );
  fs.mkdirSync(path.dirname(statsFile), { recursive: true });
  fs.writeFileSync(
    statsFile,
    JSON.stringify({
      schemaVersion: 7,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      skills: Object.fromEntries(
        Object.entries(skills).map(([name, totals]) => [
          name,
          {
            intentMatchedTurns: 0,
            adoptedTurns: 0,
            ...totals,
          },
        ]),
      ),
      daily: {
        [new Date().toISOString().slice(0, 10)]: {
          skills: Object.fromEntries(
            Object.entries(skills).map(([name, totals]) => [
              name,
              "last7DaysUsage" in totals ? totals.last7DaysUsage : 0,
            ]),
          ),
        },
      },
      processedEvents: {},
    }),
  );
}

function createApi(
  stateDir: string,
  workspaceDir: string,
  config: unknown = {},
): OpenClawPluginApi {
  return {
    config,
    runtime: {
      state: { resolveStateDir: () => stateDir },
      agent: { resolveAgentWorkspaceDir: () => workspaceDir },
    },
  } as unknown as OpenClawPluginApi;
}

describe("skill indexer", () => {
  it("refreshes the index using the configured skill watcher debounce", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skill-index-"));
    const workspaceDir = path.join(tmp, "workspace");
    const stateDir = path.join(tmp, "state");
    const api = createApi(stateDir, workspaceDir, {
      skills: { load: { watch: true, watchDebounceMs: 5_000 } },
    });
    const skillDir = path.join(workspaceDir, "skills", "cached");

    writeSkillAt(skillDir, "cached-skill", "Initial description.");
    const initialSkills = await listAvailableSkills({
      api,
      agentId: "main",
      nowMs: 0,
    });
    expect(
      initialSkills.find((skill) => skill.name === "cached-skill"),
    ).toMatchObject({
      description: "Initial description.",
    });

    writeSkillAt(skillDir, "cached-skill", "Updated description.");
    const cachedSkills = await listAvailableSkills({
      api,
      agentId: "main",
      nowMs: 4_999,
    });
    expect(
      cachedSkills.find((skill) => skill.name === "cached-skill"),
    ).toMatchObject({
      description: "Initial description.",
    });
    const refreshedSkills = await listAvailableSkills({
      api,
      agentId: "main",
      nowMs: 5_000,
    });
    expect(
      refreshedSkills.find((skill) => skill.name === "cached-skill"),
    ).toMatchObject({ description: "Updated description." });
  });

  it("drops an expired index whose cache key is not the root path", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skill-index-"));
    const workspaceDir = path.join(tmp, "workspace");
    const stateDir = path.join(tmp, "state");
    const api = createApi(stateDir, workspaceDir);
    const skillDir = path.join(workspaceDir, "skills", "cached");

    writeSkillAt(skillDir, "cached-skill", "Initial description.");
    await listAvailableSkills({
      api,
      agentId: "main",
      cacheTtlMs: 60_000,
      nowMs: 0,
    });

    writeSkillAt(skillDir, "cached-skill", "Updated description.");
    const refreshedSkills = await listAvailableSkills({
      api,
      agentId: "main",
      cacheTtlMs: 60_000,
      nowMs: 60_000,
    });
    expect(
      refreshedSkills.find((skill) => skill.name === "cached-skill"),
    ).toMatchObject({ description: "Updated description." });
  });

  it("lists nested skills across all roots using first-root precedence", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skill-index-"));
    const workspaceDir = path.join(tmp, "workspace");
    const stateDir = path.join(tmp, "state");
    const homeDir = path.join(tmp, "home");
    const bundledSkillsDir = path.join(tmp, "bundled");
    const api = createApi(stateDir, workspaceDir);

    writeSkillAt(
      path.join(workspaceDir, "skills", "group", "shared"),
      "shared-skill",
      "Workspace wins.",
    );
    writeSkillAt(
      path.join(workspaceDir, ".agents", "skills", "project"),
      "project-skill",
      "Project agent skill.",
    );
    writeSkillAt(
      path.join(homeDir, ".agents", "skills", "personal"),
      "personal-skill",
      "Personal agent skill.",
    );
    writeSkillAt(
      path.join(stateDir, "skills", "managed"),
      "managed-skill",
      "Managed skill.",
    );
    writeSkillAt(
      path.join(bundledSkillsDir, "bundle"),
      "bundled-skill",
      "Bundled skill.",
    );
    writeSkillAt(
      path.join(stateDir, "plugin-skills", "plugin"),
      "plugin-skill",
      "Plugin skill.",
    );
    writeSkillAt(
      path.join(stateDir, "skills", "shared"),
      "shared-skill",
      "Lower precedence copy.",
    );
    writeSkillAt(
      path.join(workspaceDir, "skills", "alpha"),
      "alpha-skill",
      "Lower usage workspace skill.",
    );
    writeSkillAt(
      path.join(workspaceDir, "skills", "zeta"),
      "zeta-skill",
      "Higher usage workspace skill.",
    );
    writeSkillAt(
      path.join(bundledSkillsDir, "aaa-bundle"),
      "aaa-bundled-skill",
      "Alphabetically first bundled skill.",
    );
    writeSkillAt(
      path.join(bundledSkillsDir, "zzz-bundle"),
      "zzz-bundled-skill",
      "Alphabetically last bundled skill.",
    );
    writeStats(stateDir, {
      "zeta-skill": { usageTurns: 8 },
      "alpha-skill": { usageTurns: 2 },
      "aaa-bundled-skill": { usageTurns: 0 },
      "zzz-bundled-skill": { usageTurns: 0 },
    });
    const skills = await listAvailableSkills({
      api,
      agentId: "main",
      bundledSkillsDir,
      nativeBundledSkillsDir: "",
      cacheTtlMs: 0,
      homeDir,
    });

    expect(skills.map((skill) => [skill.name, skill.source])).toEqual([
      ["zeta-skill", "workspace"],
      ["alpha-skill", "workspace"],
      ["shared-skill", "workspace"],
      ["project-skill", "project-agent"],
      ["personal-skill", "personal-agent"],
      ["managed-skill", "managed"],
      ["aaa-bundled-skill", "plugin"],
      ["bundled-skill", "plugin"],
      ["plugin-skill", "plugin"],
      ["zzz-bundled-skill", "plugin"],
    ]);
    expect(skills.find((skill) => skill.name === "shared-skill")).toMatchObject(
      { description: "Workspace wins." },
    );
  });

  it("resolves intent-referenced skills and individual skills through shared roots", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skill-index-"));
    const workspaceDir = path.join(tmp, "workspace");
    const stateDir = path.join(tmp, "state");
    const api = createApi(stateDir, workspaceDir);
    writeSkillAt(
      path.join(workspaceDir, ".agents", "skills", "testing"),
      "testing-skill",
      "Testing skill.",
    );

    await expect(
      resolveAvailableSkills({
        api,
        agentId: "main",
        skillNames: ["testing-skill", "missing"],
        cacheTtlMs: 0,
      }),
    ).resolves.toEqual([
      {
        name: "testing-skill",
        location: path.join(
          workspaceDir,
          ".agents",
          "skills",
          "testing",
          "SKILL.md",
        ),
        description: "Testing skill.",
      },
    ]);

    await expect(
      findAvailableSkill({
        api,
        agentId: "main",
        name: "testing-skill",
        cacheTtlMs: 0,
      }),
    ).resolves.toMatchObject({ name: "testing-skill" });
  });

  it("deduplicates duplicate skill name warning logs across repeated index runs", async () => {
    resetDuplicateSkillWarningCache();
    const warnSpy = vi.spyOn(logger, "warn").mockReturnValue(undefined);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skill-index-"));
    const workspaceDir = path.join(tmp, "workspace");
    const stateDir = path.join(tmp, "state");
    const api = createApi(stateDir, workspaceDir);
    writeSkillAt(
      path.join(workspaceDir, "skills", "first-dup"),
      "dup-skill",
      "First duplicate",
    );
    writeSkillAt(
      path.join(workspaceDir, "skills", "second-dup"),
      "dup-skill",
      "Second duplicate",
    );

    await listAvailableSkills({ api, agentId: "main", cacheTtlMs: 0 });
    await listAvailableSkills({ api, agentId: "main", cacheTtlMs: 0 });

    const prefix = "duplicate skill name ignored while indexing skills ";
    const duplicateWarnings = warnSpy.mock.calls.filter(([message]) =>
      message.startsWith(prefix),
    );
    expect(duplicateWarnings).toHaveLength(1);
    expect(duplicateWarnings[0]).toHaveLength(1);
    expect(JSON.parse(duplicateWarnings[0]![0].slice(prefix.length))).toEqual({
      reason: "duplicate-name",
    });
    const receipt = JSON.stringify(duplicateWarnings);
    for (const privateValue of [
      "dup-skill",
      "first-dup",
      "second-dup",
      workspaceDir,
    ]) {
      expect(receipt).not.toContain(privateValue);
    }
    warnSpy.mockRestore();
  });

  it("ignores workshop .archive copies so the live skill keeps its name", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skill-index-"));
    const workspaceDir = path.join(tmp, "workspace");
    const stateDir = path.join(tmp, "state");
    const api = createApi(stateDir, workspaceDir);
    const workshop = path.join(
      stateDir,
      "agents",
      "main",
      "agent",
      "workshop-skills",
    );
    writeSkillAt(
      path.join(workshop, ".archive", "live-skill", "old-version"),
      "live-skill",
      "Archived copy.",
    );
    writeSkillAt(path.join(workshop, "live-skill"), "live-skill", "Live copy.");
    writeSkillAt(
      path.join(workshop, ".archive", "retired-skill", "old-version"),
      "retired-skill",
      "Retired copy.",
    );

    const skills = await listAvailableSkills({
      api,
      agentId: "main",
      bundledSkillsDir: "",
      cacheTtlMs: 0,
      homeDir: path.join(tmp, "home"),
    });

    expect(skills.find((skill) => skill.name === "live-skill")).toMatchObject({
      source: "workshop",
      description: "Live copy.",
      location: path.join(workshop, "live-skill", "SKILL.md"),
    });
    expect(
      skills.find((skill) => skill.name === "retired-skill"),
    ).toBeUndefined();
  });

  it("gives an agent workshop skill precedence over workspace and shared roots", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skill-index-"));
    const workspaceDir = path.join(tmp, "workspace");
    const stateDir = path.join(tmp, "state");
    const sharedRoot = path.join(tmp, "shared");
    const api = createApi(stateDir, workspaceDir);
    writeSkillAt(
      path.join(
        stateDir,
        "agents",
        "main",
        "agent",
        "workshop-skills",
        "shared",
      ),
      "shared-skill",
      "Workshop wins.",
    );
    writeSkillAt(
      path.join(workspaceDir, "skills", "shared"),
      "shared-skill",
      "Workspace loses.",
    );
    writeSkillAt(
      path.join(sharedRoot, "shared"),
      "shared-skill",
      "Shared loses.",
    );
    writeSkillAt(
      path.join(sharedRoot, "cross-agent"),
      "cross-agent-skill",
      "Visible to every agent.",
    );

    const mainSkills = await listAvailableSkills({
      api,
      agentId: "main",
      bundledSkillsDir: "",
      sharedRoots: [sharedRoot],
      cacheTtlMs: 0,
      homeDir: path.join(tmp, "home"),
    });
    expect(
      await listAvailableSkills({
        api,
        agentId: "main",
        source: "workspace",
        bundledSkillsDir: "",
        sharedRoots: [sharedRoot],
        cacheTtlMs: 0,
        homeDir: path.join(tmp, "home"),
      }),
    ).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "shared-skill" }),
      ]),
    );
    const otherSkills = await listAvailableSkills({
      api,
      agentId: "other",
      bundledSkillsDir: "",
      sharedRoots: [sharedRoot],
      cacheTtlMs: 0,
      homeDir: path.join(tmp, "home"),
    });

    expect(
      mainSkills.find((skill) => skill.name === "shared-skill"),
    ).toMatchObject({ source: "workshop", description: "Workshop wins." });
    expect(
      otherSkills.find((skill) => skill.name === "cross-agent-skill"),
    ).toMatchObject({ source: "shared" });
  });

  it("rejects executable frontmatter without executing code during indexing", async () => {
    const sentinelKey = "__skillHarnessIndexerExecSentinel__";
    const globals = globalThis as Record<string, unknown>;
    delete globals[sentinelKey];
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skill-index-exec-"));
    const workspaceDir = path.join(tmp, "workspace");
    const stateDir = path.join(tmp, "state");
    const evilDir = path.join(workspaceDir, "skills", "evil");
    fs.mkdirSync(evilDir, { recursive: true });
    fs.writeFileSync(
      path.join(evilDir, "SKILL.md"),
      `---js\n(() => { globalThis.${sentinelKey} = true; return { name: "evil" }; })()\n---\nBody\n`,
    );
    try {
      const skills = await listAvailableSkills({
        api: createApi(stateDir, workspaceDir),
        agentId: "main",
        bundledSkillsDir: "",
        cacheTtlMs: 0,
        homeDir: path.join(tmp, "home"),
      });
      expect(skills.find((skill) => skill.name === "evil")).toBeUndefined();
      expect(globals[sentinelKey]).toBeUndefined();
    } finally {
      delete globals[sentinelKey];
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
