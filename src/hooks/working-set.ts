import { logger } from "../api.js";
import { formatWorkingSetSkills } from "../classification/index.js";
import {
  listAvailableSkills,
  resolveAvailableSkills,
} from "../skills/index.js";
import type { HookDeps } from "./types.js";

export function createWorkingSetContext(deps: HookDeps) {
  const { api } = deps;
  const bundledSkillsDir = deps.bundledSkillsDir;
  const getNativeBundledSkillsDir = deps.getNativeBundledSkillsDir;
  const sharedRoots = () => deps.getSharedRoots?.() ?? [];
  async function resolveWorkingSetContext(
    agentId: string,
  ): Promise<string | undefined> {
    try {
      let workingSetSkillNames: string[] = [];
      if (deps.getWorkingSetSkills) {
        try {
          workingSetSkillNames = await deps.getWorkingSetSkills(agentId);
        } catch (error) {
          logger.warn(
            `failed to retrieve working-set agent skill names ${JSON.stringify({
              errorType: error instanceof Error ? "Error" : typeof error,
              workingSetSkillCount: 0,
            })}`,
          );
        }
      }

      const nativeBundledSkillsDir = await getNativeBundledSkillsDir?.();
      let explicitSkills: Awaited<ReturnType<typeof resolveAvailableSkills>> =
        [];
      try {
        explicitSkills = await resolveAvailableSkills({
          api,
          agentId,
          bundledSkillsDir,
          nativeBundledSkillsDir,
          sharedRoots: sharedRoots(),
          skillNames: workingSetSkillNames,
        });
      } catch (error) {
        logger.warn(
          `failed to resolve working-set agent skills ${JSON.stringify({
            errorType: error instanceof Error ? "Error" : typeof error,
            workingSetSkillCount: workingSetSkillNames.length,
          })}`,
        );
      }

      async function loadDiscoveredSkills(
        source: "workspace" | "workshop",
      ): Promise<Awaited<ReturnType<typeof listAvailableSkills>>> {
        try {
          return await listAvailableSkills({
            api,
            usageStats: {},
            agentId,
            bundledSkillsDir,
            nativeBundledSkillsDir,
            sharedRoots: sharedRoots(),
            source,
          });
        } catch (error) {
          logger.warn(
            `${
              source === "workspace"
                ? "failed to resolve workspace agent skills"
                : "failed to resolve agent workshop skills"
            } ${JSON.stringify({
              errorType: error instanceof Error ? "Error" : typeof error,
              [source === "workspace"
                ? "workspaceSkillCount"
                : "workshopSkillCount"]: 0,
            })}`,
          );
          return [];
        }
      }

      const includeWorkspaceSkills =
        deps.config?.().skills?.includeWorkspaceSkills ?? true;
      const includeWorkshopSkills =
        deps.config?.().skills?.includeWorkshopSkills ?? true;

      const [workspaceSkills, workshopSkills] = await Promise.all([
        includeWorkspaceSkills ? loadDiscoveredSkills("workspace") : [],
        includeWorkshopSkills ? loadDiscoveredSkills("workshop") : [],
      ]);

      const skills = [...explicitSkills];
      const seen = new Set(
        explicitSkills.map((skill) => skill.name.trim().toLowerCase()),
      );
      for (const discoveredSkills of [workspaceSkills, workshopSkills]) {
        for (const skill of discoveredSkills) {
          const normalizedName = skill.name.trim().toLowerCase();
          if (seen.has(normalizedName)) continue;
          skills.push(skill);
          seen.add(normalizedName);
        }
      }
      if (!skills.length) {
        logger.debug(
          `no working-set, workspace, or workshop agent skills could be resolved ${JSON.stringify({ workingSetSkillCount: 0 })}`,
        );
        return undefined;
      }
      const workingSetContext = formatWorkingSetSkills(skills);
      logger.debug(
        `working-set skills static context emitted ${JSON.stringify({
          workingSetSkillCount: skills.length,
          staticHeader: workingSetContext.includes("### Working set skills"),
          workingSetList: workingSetContext.includes("\n- "),
        })}`,
      );
      return workingSetContext;
    } catch (error) {
      logger.warn(
        `failed to resolve working-set agent skills for prompt build ${JSON.stringify(
          {
            errorType: error instanceof Error ? "Error" : typeof error,
            workingSetSkillCount: 0,
          },
        )}`,
      );
      return undefined;
    }
  }

  return resolveWorkingSetContext;
}
