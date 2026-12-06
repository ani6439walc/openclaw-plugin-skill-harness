import fs from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readAvailableSkill } from "./files.js";
import type { OpenClawPluginApi } from "../../api.js";

function createApi(stateDir: string, workspaceDir: string): OpenClawPluginApi {
  return {
    config: {},
    runtime: {
      state: { resolveStateDir: () => stateDir },
      agent: { resolveAgentWorkspaceDir: () => workspaceDir },
    },
  } as unknown as OpenClawPluginApi;
}

function writeSkill(root: string): void {
  const skillDir = path.join(root, "skills", "writer");
  fs.mkdirSync(path.join(skillDir, "references"), { recursive: true });
  fs.mkdirSync(path.join(skillDir, "templates"), { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, "SKILL.md"),
    "---\nname: writer\ndescription: Write well.\n---\n\n# Writer\n",
  );
  fs.writeFileSync(
    path.join(skillDir, "references", "style.md"),
    "Style guide",
  );
  fs.writeFileSync(path.join(skillDir, "templates", "note.md"), "Template");
}

function writeStats(stateDir: string): void {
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
      skills: {
        writer: {
          usageTurns: 9,
          intentMatchedTurns: 10,
          adoptedTurns: 7,
          adoptionRate: 0.7,
          last7DaysUsage: 4,
          lifecycle: "active",
          needsReview: false,
        },
      },
    }),
  );
}

describe("readAvailableSkill", () => {
  it("follows linked skill roots and only lists readable files inside their real root", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skill-links-"));
    try {
      const workspaceDir = path.join(tmp, "workspace");
      const external = path.join(tmp, "external");
      writeSkill(external);
      const realRoot = path.join(external, "skills", "writer");
      fs.mkdirSync(path.join(workspaceDir, "skills"), { recursive: true });
      fs.symlinkSync(realRoot, path.join(tmp, "first-link"));
      fs.symlinkSync(
        path.join(tmp, "first-link"),
        path.join(workspaceDir, "skills", "writer"),
      );
      const refs = path.join(realRoot, "references");
      fs.symlinkSync("style.md", path.join(refs, "alias.md"));
      fs.symlinkSync("../templates", path.join(refs, "internal-dir"));
      fs.writeFileSync(path.join(tmp, "outside.md"), "outside");
      fs.symlinkSync(
        path.join(tmp, "outside.md"),
        path.join(refs, "outside.md"),
      );
      fs.symlinkSync(tmp, path.join(refs, "outside-dir"));
      fs.symlinkSync("missing", path.join(refs, "dangling"));
      fs.symlinkSync("cycle", path.join(refs, "cycle"));
      fs.symlinkSync(".", path.join(refs, "parent-loop"));
      execFileSync("mkfifo", [path.join(refs, "pipe")]);
      const params = {
        api: createApi(path.join(tmp, "state"), workspaceDir),
        agentId: "main",
        name: "writer",
        cacheTtlMs: 0,
      };
      const main = await readAvailableSkill(params);
      expect(main).toMatchObject({
        success: true,
        linked_files: {
          references: [
            "references/alias.md",
            "references/internal-dir/note.md",
            "references/style.md",
          ],
        },
      });
      for (const filePath of [
        "references/style.md",
        "references/alias.md",
        "references/internal-dir/note.md",
      ]) {
        expect(await readAvailableSkill({ ...params, filePath })).toMatchObject(
          { success: true },
        );
      }
      for (const filePath of [
        "references/outside.md",
        "references/outside-dir/outside.md",
        "references/dangling",
        "references/cycle",
        "references/pipe",
        "references/internal-dir",
        "../outside.md",
      ]) {
        expect(await readAvailableSkill({ ...params, filePath })).toMatchObject(
          { success: false },
        );
      }
      fs.renameSync(
        path.join(realRoot, "SKILL.md"),
        path.join(tmp, "external-skill.md"),
      );
      fs.symlinkSync(
        path.join(tmp, "external-skill.md"),
        path.join(realRoot, "SKILL.md"),
      );
      expect(await readAvailableSkill(params)).toMatchObject({
        success: false,
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reads main skill content and linked support files", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skill-files-"));
    const workspaceDir = path.join(tmp, "workspace");
    const stateDir = path.join(tmp, "state");
    writeSkill(workspaceDir);
    writeStats(stateDir);

    const result = await readAvailableSkill({
      api: createApi(stateDir, workspaceDir),
      agentId: "main",
      name: "writer",
      cacheTtlMs: 0,
    });

    expect(result).toMatchObject({
      success: true,
      name: "writer",
      description: "Write well.",
      usage_stats: {
        usage_turns: 9,
        intent_matched_turns: 10,
        adopted_turns: 7,
        adoption_rate: 0.7,
        last_7_days_usage: 4,
        lifecycle: "active",
        needs_review: false,
      },
      linked_files: {
        references: ["references/style.md"],
        templates: ["templates/note.md"],
      },
    });
    expect(result.success ? result.content : "").toContain("# Writer");
  });

  it("reads allowed support files", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skill-files-"));
    const workspaceDir = path.join(tmp, "workspace");
    const stateDir = path.join(tmp, "state");
    writeSkill(workspaceDir);

    await expect(
      readAvailableSkill({
        api: createApi(stateDir, workspaceDir),
        agentId: "main",
        name: "writer",
        filePath: "references/style.md",
        cacheTtlMs: 0,
      }),
    ).resolves.toMatchObject({
      success: true,
      name: "writer",
      file: "references/style.md",
      content: "Style guide",
      file_type: ".md",
      related_skills: [],
    });
  });

  it("lists and reads visible companion files and rejects excluded paths", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skill-companions-"));
    try {
      const workspaceDir = path.join(tmp, "workspace");
      writeSkill(workspaceDir);
      const root = path.join(workspaceDir, "skills", "writer");
      const other = [
        "agents/reviewer.md",
        "docs/guide.md",
        "resources/theme.css",
        "SKILL-MECHANICS.md",
      ];
      const excluded = [
        ".env",
        ".git/config",
        ".github/workflows/ci.yml",
        "docs/.DS_Store",
        "references/.cache/content",
        "node_modules/pkg/file.js",
        "docs/node_modules/pkg/file.js",
      ];
      for (const file of [...other, ...excluded]) {
        const target = path.join(root, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, file);
      }
      fs.symlinkSync(".env", path.join(root, "hidden-alias"));
      fs.symlinkSync("node_modules", path.join(root, "packages"));
      const params = {
        api: createApi(path.join(tmp, "state"), workspaceDir),
        agentId: "main",
        name: "writer",
        homeDir: path.join(tmp, "home"),
      };
      const main = await readAvailableSkill(params);
      expect(main).toMatchObject({
        success: true,
        linked_files: {
          references: ["references/style.md"],
          templates: ["templates/note.md"],
          other,
        },
      });
      for (const filePath of other) {
        expect(await readAvailableSkill({ ...params, filePath })).toMatchObject(
          {
            success: true,
            file: filePath,
            content: filePath,
          },
        );
      }
      for (const filePath of [
        ...excluded,
        "hidden-alias",
        "packages/pkg/file.js",
        "",
        "  ",
        "../writer/docs/guide.md",
        "docs/../references/style.md",
        path.join(root, "docs/guide.md"),
      ]) {
        expect(
          await readAvailableSkill({ ...params, filePath }),
          filePath,
        ).toMatchObject({
          success: false,
          available_files: { other },
        });
      }
      for (const filePath of ["SKILL.md", "./SKILL.md"]) {
        expect(await readAvailableSkill({ ...params, filePath })).toMatchObject(
          {
            success: false,
            error: "Omit file_path to read SKILL.md",
          },
        );
      }
      expect(
        await readAvailableSkill({ ...params, name: "missing" }),
      ).toMatchObject({ success: false });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
