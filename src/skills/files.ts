import { promises as fs } from "node:fs";
import path from "node:path";
import { listConfinedFiles, resolveConfinedFile } from "./paths.js";
import {
  createSupportPathFilter,
  isSupportFileSegment,
} from "./support-files.js";
import { listAvailableSkills } from "./indexer.js";
import { DEFAULT_SKILL_SEARCH } from "../config.js";
import { matchAvailableSkillNamesWithTokens } from "./name-index.js";
import { relatedSkillsBySkillName } from "./related.js";
import type {
  LinkedSkillFiles,
  SkillReadParams,
  SkillReadResult,
} from "./types.js";
import { readSkillUsageStats, skillUsageStatsForName } from "./usage-stats.js";

const SUPPORT_DIRECTORIES = [
  "references",
  "templates",
  "scripts",
  "assets",
  "examples",
] as const;

export async function listLinkedSkillFiles(
  skillDir: string,
): Promise<LinkedSkillFiles | undefined> {
  const linkedFiles: LinkedSkillFiles = {};
  for (const file of await listConfinedFiles(
    skillDir,
    skillDir,
    isSupportFileSegment,
    await createSupportPathFilter(skillDir),
  )) {
    const relative = path.relative(skillDir, file).split(path.sep).join("/");
    if (relative === "SKILL.md") continue;
    const group =
      SUPPORT_DIRECTORIES.find((dir) => relative.startsWith(dir + "/")) ??
      "other";
    (linkedFiles[group] ??= []).push(relative);
  }
  return Object.keys(linkedFiles).length > 0 ? linkedFiles : undefined;
}

function validateSupportPath(
  skillDir: string,
  filePath: string,
):
  | { success: true; resolvedPath: string; normalizedFilePath: string }
  | {
      success: false;
      error: string;
    } {
  const trimmed = filePath.trim();
  if (!trimmed) return { success: false, error: "file_path cannot be blank" };
  if (path.win32.parse(trimmed).root) {
    return { success: false, error: "file_path must be relative" };
  }
  const segments = trimmed.split(path.sep === "\\" ? /[\\/]/ : "/");
  if (segments.includes("..")) {
    return { success: false, error: "file_path cannot contain traversal" };
  }
  const resolvedPath = path.resolve(skillDir, trimmed);
  const normalizedFilePath = path.relative(skillDir, resolvedPath);
  if (!normalizedFilePath) {
    return {
      success: false,
      error: "file_path must name a file inside the skill directory",
    };
  }
  if (normalizedFilePath === "SKILL.md") {
    return { success: false, error: "Omit file_path to read SKILL.md" };
  }
  if (!normalizedFilePath.split(path.sep).every(isSupportFileSegment)) {
    return {
      success: false,
      error: "file_path contains an excluded file or directory name",
    };
  }
  return {
    success: true,
    resolvedPath,
    normalizedFilePath: normalizedFilePath.split(path.sep).join("/"),
  };
}

export async function readAvailableSkill(
  params: SkillReadParams,
): Promise<SkillReadResult> {
  const availableSkills = await listAvailableSkills({
    ...params,
    usageStats: {},
  });
  const skill = availableSkills.find(
    ({ name }) => name.toLowerCase() === params.name.trim().toLowerCase(),
  );
  if (!skill) {
    const { candidates } = matchAvailableSkillNamesWithTokens({
      skills: availableSkills,
      input: params.name,
      options: params.nameMatch ?? DEFAULT_SKILL_SEARCH.nameMatch,
    });
    return {
      success: false,
      error: `Skill not found: ${params.name}`,
      hint: "Check the suggested names or use skill_search to find a visible skill.",
      suggested_skills: candidates
        .slice(0, 10)
        .map(({ skillName }) => skillName),
    };
  }

  const skillDir = path.dirname(skill.location);
  const relatedSkills =
    (
      await relatedSkillsBySkillName(availableSkills, params.api, [skill.name])
    ).get(skill.name.toLowerCase()) ?? [];
  if (params.filePath === undefined) {
    try {
      const resolved = await resolveConfinedFile(skillDir, skill.location);
      if (!resolved)
        throw new Error(
          "Skill file must be a regular file within the skill directory",
        );
      const usageStats = await readSkillUsageStats(params);
      const linkedFiles = await listLinkedSkillFiles(skillDir);
      return {
        success: true,
        name: skill.name,
        description: skill.description,
        content: await fs.readFile(resolved, "utf-8"),
        path: skill.location,
        skill_dir: skillDir,
        ...(linkedFiles ? { linked_files: linkedFiles } : {}),
        usage_stats: skillUsageStatsForName(usageStats, skill.name),
        related_skills: relatedSkills,
        ...(skill.source ? { source: skill.source } : {}),
        readiness_status: "available",
      };
    } catch (err) {
      return {
        success: false,
        error: `Failed to read skill: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const validation = validateSupportPath(skillDir, params.filePath);
  if (!validation.success) {
    return {
      success: false,
      error: validation.error,
      available_files: await listLinkedSkillFiles(skillDir),
    };
  }

  try {
    const resolved = await resolveConfinedFile(
      skillDir,
      validation.resolvedPath,
      isSupportFileSegment,
    );
    const includePath = await createSupportPathFilter(skillDir);
    if (
      !resolved ||
      !(await includePath(validation.resolvedPath, resolved, false))
    )
      throw new Error(
        "Support file must be a visible regular file within the skill directory",
      );
    return {
      success: true,
      name: skill.name,
      file: validation.normalizedFilePath,
      content: await fs.readFile(resolved, "utf-8"),
      file_type: path.extname(validation.normalizedFilePath),
      related_skills: relatedSkills,
    };
  } catch (err) {
    return {
      success: false,
      error: `Failed to read support file: ${err instanceof Error ? err.message : String(err)}`,
      available_files: await listLinkedSkillFiles(skillDir),
    };
  }
}
