import { promises as fs } from "node:fs";
import path from "node:path";

/** Resolve links relative to the real skill root, including linked skill roots. */
export async function resolveConfinedPath(
  root: string,
  candidate: string,
  includeSegment?: (name: string) => boolean,
  onReadError?: (error: unknown) => void,
): Promise<string | undefined> {
  try {
    return await resolveFromRoot(
      await fs.realpath(root),
      candidate,
      includeSegment,
      onReadError,
    );
  } catch (error) {
    onReadError?.(error);
    return;
  }
}

async function resolveFromRoot(
  rootReal: string,
  candidate: string,
  includeSegment?: (name: string) => boolean,
  onReadError?: (error: unknown) => void,
): Promise<string | undefined> {
  try {
    const candidateReal = await fs.realpath(candidate);
    const relative = path.relative(rootReal, candidateReal);
    if (
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative) ||
      (relative &&
        includeSegment &&
        !relative.split(path.sep).every(includeSegment))
    )
      return;
    return candidateReal;
  } catch (error) {
    onReadError?.(error);
    return;
  }
}

export async function resolveConfinedFile(
  root: string,
  candidate: string,
  includeSegment?: (name: string) => boolean,
  onReadError?: (error: unknown) => void,
): Promise<string | undefined> {
  return regularFile(
    await resolveConfinedPath(root, candidate, includeSegment, onReadError),
    onReadError,
  );
}

async function regularFile(
  resolved: string | undefined,
  onReadError?: (error: unknown) => void,
): Promise<string | undefined> {
  if (!resolved) return;
  try {
    if ((await fs.stat(resolved)).isFile()) return resolved;
  } catch (error) {
    onReadError?.(error);
    return;
  }
}

/** Keep alias paths in results while preventing directory-link recursion. */
export async function listConfinedFiles(
  root: string,
  directory: string,
  includeSegment?: (name: string) => boolean,
  includePath?: (
    candidate: string,
    resolved: string,
    isDirectory: boolean,
  ) => Promise<boolean>,
): Promise<string[]> {
  let rootReal: string;
  try {
    rootReal = await fs.realpath(root);
  } catch {
    return [];
  }
  async function walk(dir: string, ancestors: Set<string>): Promise<string[]> {
    const resolved = await resolveFromRoot(rootReal, dir, includeSegment);
    if (
      !resolved ||
      ancestors.has(resolved) ||
      (includePath && !(await includePath(dir, resolved, true)))
    )
      return [];
    const nextAncestors = new Set(ancestors).add(resolved);
    try {
      const entries = await fs.readdir(resolved, { withFileTypes: true });
      const files: string[] = [];
      for (const entry of entries.sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        if (includeSegment && !includeSegment(entry.name)) continue;
        const entryPath = path.join(dir, entry.name);
        const file = await regularFile(
          await resolveFromRoot(rootReal, entryPath, includeSegment),
        );
        if (file) {
          if (!includePath || (await includePath(entryPath, file, false)))
            files.push(entryPath);
        } else if (entry.isDirectory() || entry.isSymbolicLink())
          files.push(...(await walk(entryPath, nextAncestors)));
      }
      return files;
    } catch {
      return [];
    }
  }
  return walk(directory, new Set());
}
