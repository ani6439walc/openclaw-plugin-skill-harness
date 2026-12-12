import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { readJsonFile, writeJsonAtomic } from "../file-utils.js";
import { listConfinedFiles, resolveConfinedFile } from "../skills/paths.js";
import type { AvailableSkill } from "../skills/types.js";

export type SnapshotSkill = Pick<
  AvailableSkill,
  "name" | "description" | "location"
> & {
  realLocation: string;
};

const metadataSchema = z.object({
  version: z.literal(1),
  signature: z.string().regex(/^[a-f0-9]{64}$/),
  ready: z.boolean(),
  connection: z.string().regex(/^[a-f0-9]{64}$/),
  agents: z.record(
    z.string(),
    z.array(
      z.object({
        name: z.string(),
        description: z.string(),
        location: z.string(),
        realLocation: z.string(),
      }),
    ),
  ),
});
type Metadata = z.infer<typeof metadataSchema>;
const METADATA_FILE = "snapshot.json";

export function readSnapshotMetadata(root: string): Metadata | undefined {
  try {
    return metadataSchema.parse(readJsonFile(path.join(root, METADATA_FILE)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

export function writeSnapshotMetadata(
  root: string,
  metadata: Omit<Metadata, "version" | "agents"> & {
    agents: Record<string, readonly SnapshotSkill[]>;
  },
): void {
  writeJsonAtomic(
    path.join(root, METADATA_FILE),
    { version: 1, ...metadata },
    { mode: 0o600 },
  );
}

export async function resolveSnapshotSkills(
  skills: readonly AvailableSkill[],
): Promise<SnapshotSkill[]> {
  const resolved = await Promise.all(
    skills.map(async ({ name, location, description }) => {
      const realLocation = await resolveConfinedFile(
        path.dirname(location),
        location,
      );
      return {
        name,
        location,
        description,
        realLocation: realLocation ?? path.resolve(location),
      };
    }),
  );
  return resolved;
}

export function mergeSnapshotSkills(
  groups: Iterable<readonly SnapshotSkill[]>,
): SnapshotSkill[] | undefined {
  const winners = new Map<string, SnapshotSkill>();
  for (const skills of groups) {
    for (const skill of skills) {
      const key = skill.name.toLowerCase();
      const winner = winners.get(key);
      if (winner && winner.realLocation !== skill.realLocation) return;
      if (!winner) winners.set(key, skill);
    }
  }
  return [...winners.values()].sort((left, right) =>
    left.name.localeCompare(right.name),
  );
}

async function identity(
  root: string,
  file: string,
): Promise<readonly unknown[]> {
  const real = await resolveConfinedFile(root, file);
  if (!real) return [null];
  const { size, mtimeMs } = await stat(real);
  return [real, size, mtimeMs];
}

export async function snapshotSignature(
  skills: readonly SnapshotSkill[],
): Promise<string> {
  const entries = await Promise.all(
    skills.map(async (skill) => {
      const root = path.dirname(skill.location);
      const references = await listConfinedFiles(
        root,
        path.join(root, "references"),
      );
      const main = await identity(root, skill.location);
      if (main[0] && main[0] !== skill.realLocation) {
        throw new Error("Skill file identity changed during indexing");
      }
      return [
        skill.name,
        skill.description,
        main,
        await Promise.all(
          references
            .sort()
            .map(async (ref) => [
              path.relative(root, ref),
              ...(await identity(root, ref)),
            ]),
        ),
      ];
    }),
  );
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}
