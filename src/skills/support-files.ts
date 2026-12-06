import { constants, promises as fs } from "node:fs";
import path from "node:path";
import ignore, { type Ignore } from "ignore";
import { resolveConfinedPath } from "./paths.js";

const ignoreOptions = { ignorecase: process.platform === "win32" };
const excludedNames = new Set([
  "node_modules",
  "__pycache__",
  "venv",
  "__MACOSX",
  "Thumbs.db",
]);
const excludedSuffixes = [".egg-info", ".dist-info", ".pyc", ".pyo"];

export function isSupportFileSegment(name: string): boolean {
  return (
    !name.startsWith(".") &&
    !excludedNames.has(name) &&
    !excludedSuffixes.some((suffix) => name.endsWith(suffix))
  );
}

function relativePath(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}

// Rebase nested rules so a single matcher can apply parent and child rules in order.
function scopedRules(directory: string, contents: string): string | string[] {
  if (!directory) return contents;
  const prefix = "/" + directory.replace(/[\\*?\[\]]/g, "\\$&") + "/";
  const rules: string[] = [];
  for (const line of contents.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    if (!line.trim() || line.startsWith("#")) continue;
    const negative = line.startsWith("!");
    const pattern = negative ? line.slice(1) : line;
    if (!pattern || pattern.trimEnd() === "/") continue;
    const anchored =
      pattern.startsWith("/") ||
      pattern.trimEnd().replace(/\/$/, "").includes("/");
    rules.push(
      (negative ? "!" : "") +
        prefix +
        (anchored ? "" : "**/") +
        pattern.replace(/^\//, ""),
    );
  }
  return rules;
}

async function readIgnoreFile(directory: string): Promise<string> {
  const file = path.join(directory, ".gitignore");
  try {
    // Git does not follow a symlink for .gitignore. Avoid blocking on special files.
    const handle = await fs.open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      return (await handle.stat()).isFile()
        ? await handle.readFile("utf8")
        : "";
    } finally {
      await handle.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP") return "";
    throw error;
  }
}

/** Cache rule sets only for this listing or read, so edits take effect on the next call. */
export async function createSupportPathFilter(skillDir: string) {
  const realRoot = await fs.realpath(skillDir).catch(() => "");
  if (!realRoot) return async () => false;
  const cache = new Map<string, Promise<Ignore | undefined>>();

  function rulesFor(directory: string): Promise<Ignore | undefined> {
    let pending = cache.get(directory);
    if (!pending) {
      pending = loadRules(directory).catch(() => undefined);
      cache.set(directory, pending);
    }
    return pending;
  }

  async function loadRules(directory: string): Promise<Ignore | undefined> {
    const inherited = directory
      ? await rulesFor(parentDirectory(directory))
      : ignore(ignoreOptions);
    if (!inherited || (directory && inherited.ignores(directory + "/"))) return;

    const resolved = await resolveConfinedPath(
      realRoot,
      path.join(realRoot, directory),
      isSupportFileSegment,
    );
    if (!resolved) return;
    const realDirectory = relativePath(realRoot, resolved);
    if (realDirectory !== directory && !(await rulesFor(realDirectory))) return;

    const contents = await readIgnoreFile(resolved);
    return contents
      ? ignore(ignoreOptions)
          .add(inherited)
          .add(scopedRules(directory, contents))
      : inherited;
  }

  function parentDirectory(relative: string): string {
    const parent = path.posix.dirname(relative);
    return parent === "." ? "" : parent;
  }

  async function allows(relative: string, isDirectory: boolean) {
    if (!relative) return true;
    const rules = await rulesFor(parentDirectory(relative));
    return !!rules && !rules.ignores(isDirectory ? relative + "/" : relative);
  }

  return async (
    candidate: string,
    resolved: string,
    isDirectory: boolean,
  ): Promise<boolean> => {
    const logical = relativePath(skillDir, candidate);
    const real = relativePath(realRoot, resolved);
    return (
      (await allows(logical, isDirectory)) &&
      (logical === real || (await allows(real, isDirectory)))
    );
  };
}
