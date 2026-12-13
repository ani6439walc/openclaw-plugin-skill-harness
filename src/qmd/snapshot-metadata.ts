import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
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
  realDirectory: string;
};

const metadataSchema = z.object({
  version: z.literal(2),
  signature: z.string().regex(/^[a-f0-9]{64}$/),
  ready: z.boolean(),
  lexicalReady: z.boolean().optional(),
  lexicalGeneration: z.uuid().optional(),
  connection: z.string().regex(/^[a-f0-9]{64}$/),
  agents: z.record(
    z.string(),
    z.array(
      z.object({
        name: z.string(),
        description: z.string(),
        location: z.string(),
        realLocation: z.string(),
        realDirectory: z.string(),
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
    { version: 2, ...metadata },
    { mode: 0o600 },
  );
}

export async function resolveSnapshotSkills(
  skills: readonly AvailableSkill[],
): Promise<SnapshotSkill[]> {
  const resolved = await Promise.all(
    skills.map(async ({ name, location, description }) => {
      const directory = path.dirname(location);
      const [realDirectory, realLocation] = await Promise.all([
        realpath(directory).catch(() => path.resolve(directory)),
        resolveConfinedFile(directory, location),
      ]);
      return {
        name,
        location,
        description,
        realDirectory,
        realLocation: realLocation ?? path.resolve(location),
      };
    }),
  );
  return resolved;
}

// Ordinary names remain readable. The reserved prefix separates encoded names
// from literal names, including hex strings that happen to resemble a digest.
export function snapshotSkillSegment(name: string): string {
  if (/^[a-z0-9_-]{1,180}$/u.test(name)) return name;
  return "~" + createHash("sha256").update(JSON.stringify(name)).digest("hex");
}

export function catalogSignature(skills: readonly SnapshotSkill[]): string {
  const entries = skills.map((skill) => ({
    segment: snapshotSkillSegment(skill.name),
    name: skill.name,
    directory: skill.realDirectory,
    location: skill.realLocation,
  }));
  entries.sort((a, b) => a.segment.localeCompare(b.segment));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

export function skillsForCatalog(
  agents: ReadonlyMap<string, readonly SnapshotSkill[]>,
  signature: string,
): SnapshotSkill[] | undefined {
  const catalogs = [...agents.values()];
  if (catalogs.some((skills) => catalogSignature(skills) !== signature)) return;
  return [...(catalogs[0] ?? [])].sort((a, b) => a.name.localeCompare(b.name));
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
      const root = skill.realDirectory;
      const references = await listConfinedFiles(
        root,
        path.join(root, "references"),
      );
      const main = await identity(root, skill.realLocation);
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
