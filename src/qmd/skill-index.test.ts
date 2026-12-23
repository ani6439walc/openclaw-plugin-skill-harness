import { DEFAULT_SKILL_SEARCH, resolveConfig } from "../config.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createBackgroundRunner } from "../subagent-runtime.js";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { promises as fsPromises } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { QMDStore } from "@wei840222/qmd";
import { resetApiLogger, setApiLogger } from "../api.js";
import { snapshotSkillSegment } from "./snapshot-metadata.js";
import { createSkillIndexGc } from "./skill-index-gc.js";
import type { AvailableSkill } from "../skills/types.js";
import type { ResolvedQmdConfig } from "../types.js";
import {
  createSkillQmdIndex,
  safeErrorDiagnostic,
  safePathSegment,
  skillIndexFingerprint,
  skillIdentityFromDocsPath,
  writeSkillSnapshot,
} from "./skill-index.js";

describe("safeErrorDiagnostic", () => {
  it("keeps name, code, and a truncated redacted message", () => {
    const error = Object.assign(
      new Error(
        `upstream rejected api-key="***" Authorization: Bearer *** ${"sk-"}liveSecretValue ${"x".repeat(300)}`,
      ),
      { code: "PROVIDER_REJECTED", cause: new Error("nested secret=***") },
    );
    error.name = "EmbeddingProviderError";

    const diagnostic = safeErrorDiagnostic(error);

    expect(diagnostic.errorName).toBe("EmbeddingProviderError");
    expect(diagnostic.errorCode).toBe("PROVIDER_REJECTED");
    expect(
      diagnostic.errorMessage.startsWith("upstream rejected api-key="),
    ).toBe(true);
    expect(diagnostic.errorMessage).toContain("Authorization: Bearer ");
    expect(diagnostic.errorMessage.endsWith("...")).toBe(true);
    expect(diagnostic.errorMessage.length).toBeLessThanOrEqual(180);
    expect(diagnostic.errorMessage).not.toContain("***");
    expect(diagnostic.errorMessage).not.toContain("liveSecret");
    expect(JSON.stringify(diagnostic)).not.toContain("nested secret");
    expect(diagnostic).not.toHaveProperty("stack");
    expect(diagnostic).not.toHaveProperty("cause");
  });

  it("omits non-string codes", () => {
    expect(
      safeErrorDiagnostic(Object.assign(new Error("sqlite busy"), { code: 5 })),
    ).toEqual({
      errorName: "Error",
      errorMessage: "sqlite busy",
    });
  });
});

const roots: string[] = [];
let nowMs = 1_000;

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
  vi.restoreAllMocks();
  resetApiLogger();
  nowMs = 1_000;
});

const qmdConfig: ResolvedQmdConfig = {
  timeoutMs: 1_234,
  embedding: {
    baseUrl: "https://embedding.example.test/v1",
    model: "embedding-model",
    apiKey: "embedding-key",
  },
  expansion: {
    baseUrl: "https://expand.example.test/v1",
    model: "expand-model",
    apiKey: "expand-key",
  },
  skills: {
    search: {
      ...DEFAULT_SKILL_SEARCH,
      collectionWeights: { nameMatch: 4, meta: 2, body: 1, references: 0.5 },
    },
  },
};

async function createSkillFixture(params: {
  name: string;
  description: string;
  body: string;
  references?: Record<string, string>;
  source?: AvailableSkill["source"];
}): Promise<AvailableSkill> {
  const root = await mkdtemp(path.join(tmpdir(), "skill-harness-skill-"));
  roots.push(root);
  const skillDir = path.join(root, params.name);
  await mkdir(path.join(skillDir, "references"), { recursive: true });
  const location = path.join(skillDir, "SKILL.md");
  await writeFile(
    location,
    `---\nname: ${params.name}\ndescription: ${params.description}\n---\n\n${params.body}\n`,
    "utf8",
  );
  for (const [relative, content] of Object.entries(params.references ?? {})) {
    const target = path.join(skillDir, "references", relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
  return {
    name: params.name,
    description: params.description,
    location,
    source: params.source ?? "workspace",
  };
}

function createStoreDouble(params: {
  search?: ReturnType<typeof vi.fn>;
  close?: ReturnType<typeof vi.fn>;
  update?: ReturnType<typeof vi.fn>;
  embed?: ReturnType<typeof vi.fn>;
  getStatus?: ReturnType<typeof vi.fn>;
  internal?: QMDStore["internal"];
}) {
  return {
    update: params.update ?? vi.fn().mockResolvedValue({}),
    embed: params.embed ?? vi.fn().mockResolvedValue({ errors: 0 }),
    getStatus:
      params.getStatus ??
      vi.fn().mockResolvedValue({ needsEmbedding: 0, totalDocuments: 1 }),
    search: params.search ?? vi.fn().mockResolvedValue([]),
    searchLex: vi.fn().mockResolvedValue([]),
    searchVector: vi.fn().mockResolvedValue([]),
    close: params.close ?? vi.fn().mockResolvedValue(undefined),
    ...(params.internal ? { internal: params.internal } : {}),
  } as unknown as QMDStore;
}

function scheduleSkills(
  index: ReturnType<typeof createSkillQmdIndex>,
  agentId: string,
  skills: readonly AvailableSkill[],
  sourceRoots: readonly string[] = ["/shared-skills"],
): void {
  index.schedule(agentId, { skills, sourceRoots });
}

async function waitFor(
  condition: () => boolean,
  message: string,
): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(message);
}

describe("writeSkillSnapshot", () => {
  it("indexes linked skill roots and internal reference aliases but rejects external skill bodies", async () => {
    const skill = await createSkillFixture({
      name: "linked",
      description: "Linked skill",
      body: "Allowed body",
    });
    const realRoot = path.dirname(skill.location);
    const aliases = await mkdtemp(path.join(tmpdir(), "skill-harness-alias-"));
    roots.push(aliases);
    await symlink(realRoot, path.join(aliases, "linked"));
    skill.location = path.join(aliases, "linked", "SKILL.md");
    await mkdir(path.join(realRoot, "templates"));
    await writeFile(
      path.join(realRoot, "templates", "note.md"),
      "Allowed template",
    );
    await symlink(
      "../templates",
      path.join(realRoot, "references", "templates"),
    );
    await symlink(".", path.join(realRoot, "references", "loop"));
    const docsRoot = path.join(aliases, "docs");
    await writeSkillSnapshot({ docsRoot, skills: [skill] });
    expect(
      await readFile(path.join(docsRoot, "body", "linked", "SKILL.md"), "utf8"),
    ).toContain("Allowed body");
    expect(
      await readFile(
        path.join(docsRoot, "references", "linked", "templates", "note.md"),
        "utf8",
      ),
    ).toContain("Allowed template");
    await rm(path.join(realRoot, "SKILL.md"));
    await writeFile(
      path.join(aliases, "external.md"),
      "External body must not be copied",
    );
    await symlink(
      path.join(aliases, "external.md"),
      path.join(realRoot, "SKILL.md"),
    );
    await writeSkillSnapshot({ docsRoot, skills: [skill] });
    expect(
      await readFile(path.join(docsRoot, "body", "linked", "SKILL.md"), "utf8"),
    ).not.toContain("External body");
  });

  it("materializes pure content docs without identity sidecars", async () => {
    const skill = await createSkillFixture({
      name: "travel-planning",
      description: "Plan trips",
      body: "Use the travel checklist.",
      references: {
        "airports.md": "---\ntitle: Airports\n---\n\nMajor airports list",
        "nested/hotels.md": "Hotel notes",
      },
    });
    const docsRoot = await mkdtemp(path.join(tmpdir(), "skill-harness-docs-"));
    roots.push(docsRoot);

    const collections = await writeSkillSnapshot({
      docsRoot,
      skills: [skill],
    });

    expect(collections).toEqual({
      "skill-meta": {
        path: path.join(docsRoot, "meta"),
        pattern: "**/meta.md",
      },
      "skill-body": {
        path: path.join(docsRoot, "body"),
        pattern: "**/SKILL.md",
      },
      "skill-references": {
        path: path.join(docsRoot, "references"),
        pattern: "**/*",
        ignore: ["**/*.identity.json", "**/*.identity.yml"],
      },
    });

    const segment = safePathSegment("travel-planning");
    const meta = await readFile(
      path.join(docsRoot, "meta", segment, "meta.md"),
      "utf8",
    );
    const body = await readFile(
      path.join(docsRoot, "body", segment, "SKILL.md"),
      "utf8",
    );
    const reference = await readFile(
      path.join(docsRoot, "references", segment, "airports.md"),
      "utf8",
    );
    const nested = await readFile(
      path.join(docsRoot, "references", segment, "nested", "hotels.md"),
      "utf8",
    );
    expect(meta).toBe("# travel-planning\n\nPlan trips\n");
    expect(meta).not.toContain("skill:");
    expect(meta).not.toContain("---");
    expect(body).toBe("Use the travel checklist.\n");
    expect(body).not.toContain("name: travel-planning");
    expect(body).not.toContain("---");
    expect(reference).toBe("Major airports list\n");
    expect(reference).not.toContain("title: Airports");
    expect(reference).not.toContain("---");
    expect(nested).toBe("Hotel notes\n");
    for (const document of [
      "meta/travel-planning/meta.md",
      "body/travel-planning/SKILL.md",
      "references/travel-planning/airports.md",
    ]) {
      for (const suffix of [".identity.yml", ".identity.json"]) {
        await expect(
          readFile(path.join(docsRoot, document + suffix)),
        ).rejects.toMatchObject({ code: "ENOENT" });
      }
    }
  });

  it("removes legacy YAML and JSON sidecars without rewriting unchanged documents", async () => {
    const skill = await createSkillFixture({
      name: "legacy",
      description: "Metadata",
      body: "Body",
      references: { "note.md": "Reference" },
    });
    const docsRoot = await mkdtemp(path.join(tmpdir(), "skill-sidecars-"));
    roots.push(docsRoot);
    await writeSkillSnapshot({ docsRoot, skills: [skill] });
    const documents = [
      "meta/legacy/meta.md",
      "body/legacy/SKILL.md",
      "references/legacy/note.md",
    ];
    for (const document of documents) {
      await fsPromises.utimes(
        path.join(docsRoot, document),
        new Date(1_000),
        new Date(1_000),
      );
      for (const suffix of [".identity.yml", ".identity.json"])
        await writeFile(path.join(docsRoot, document + suffix), "legacy");
    }
    await writeSkillSnapshot({ docsRoot, skills: [skill] });
    for (const document of documents) {
      expect(
        (await fsPromises.stat(path.join(docsRoot, document))).mtimeMs,
      ).toBe(1_000);
      for (const suffix of [".identity.yml", ".identity.json"])
        await expect(
          readFile(path.join(docsRoot, document + suffix)),
        ).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("encodes unsafe skill names into path-safe segments", () => {
    expect(safePathSegment("Weird Skill/Name")).toBe("Weird%20Skill%2FName");
    expect(safePathSegment("")).toBe("_");
    expect(safePathSegment("..")).toBe("%2E%2E");
    expect(safePathSegment("meta.v2")).toBe("meta%2Ev2");
  });

  it("skips reference symlinks that escape the skill directory", async () => {
    const skill = await createSkillFixture({
      name: "escape-refs",
      description: "Has escaping refs",
      body: "Body",
      references: {
        "safe.md": "inside references",
      },
    });
    const skillDir = path.dirname(skill.location);
    const outside = await mkdtemp(path.join(tmpdir(), "skill-harness-secret-"));
    roots.push(outside);
    const secretPath = path.join(outside, "secret.txt");
    await writeFile(secretPath, "top-secret-token", "utf8");
    await symlink(secretPath, path.join(skillDir, "references", "leak.txt"));

    const docsRoot = await mkdtemp(path.join(tmpdir(), "skill-harness-docs-"));
    roots.push(docsRoot);
    await writeSkillSnapshot({
      docsRoot,
      skills: [skill],
    });

    const segment = safePathSegment("escape-refs");
    const refsDir = path.join(docsRoot, "references", segment);
    const names = (await readdir(refsDir)).filter(
      (name) => !name.endsWith(".identity.json"),
    );
    expect(names).toEqual(["safe.md"]);
    await expect(readFile(path.join(refsDir, "safe.md"), "utf8")).resolves.toBe(
      "inside references\n",
    );
  });

  it("skips a references directory that is itself an escaping symlink", async () => {
    const skill = await createSkillFixture({
      name: "escape-root",
      description: "Escaping references root",
      body: "Body",
    });
    const skillDir = path.dirname(skill.location);
    await rm(path.join(skillDir, "references"), {
      recursive: true,
      force: true,
    });
    const outside = await mkdtemp(path.join(tmpdir(), "skill-harness-secret-"));
    roots.push(outside);
    await writeFile(
      path.join(outside, "secret.txt"),
      "top-secret-token",
      "utf8",
    );
    await symlink(outside, path.join(skillDir, "references"));

    const docsRoot = await mkdtemp(path.join(tmpdir(), "skill-harness-docs-"));
    roots.push(docsRoot);
    await writeSkillSnapshot({
      docsRoot,
      skills: [skill],
    });

    const segment = safePathSegment("escape-root");
    await expect(
      readdir(path.join(docsRoot, "references", segment)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("skillIdentityFromDocsPath", () => {
  it("parses identity from docsRoot-relative paths even with nested keywords", () => {
    const docsRoot = "/tmp/docs";
    expect(
      skillIdentityFromDocsPath({
        docsRoot,
        filepath: path.join(
          docsRoot,
          "references",
          safePathSegment("travel"),
          "references",
          "body",
          "api.md",
        ),
        collection: "skill-references",
      }),
    ).toEqual({
      skillSegment: "travel",
      relativePath: "references/references/body/api.md",
    });
  });

  it("parses identity from qmd:// virtual filepath hits", () => {
    expect(
      skillIdentityFromDocsPath({
        docsRoot: "/tmp/docs",
        filepath: "qmd://skill-meta/openclaw/meta.md",
        collection: "skill-meta",
      }),
    ).toEqual({
      skillSegment: "openclaw",
      relativePath: "meta.md",
    });

    expect(
      skillIdentityFromDocsPath({
        docsRoot: "/tmp/docs",
        filepath: "qmd://skill-body/git-master/SKILL.md",
        collection: "skill-body",
      }),
    ).toEqual({
      skillSegment: "git-master",
      relativePath: "SKILL.md",
    });

    expect(
      skillIdentityFromDocsPath({
        docsRoot: "/tmp/docs",
        filepath: "qmd://skill-references/home-assistant/workflows.md",
        collection: "skill-references",
      }),
    ).toEqual({
      skillSegment: "home-assistant",
      relativePath: "references/workflows.md",
    });
  });

  it("parses identity from collection-relative displayPath hits", () => {
    expect(
      skillIdentityFromDocsPath({
        docsRoot: "/tmp/docs",
        filepath: "openclaw/meta.md",
        collection: "skill-meta",
      }),
    ).toEqual({
      skillSegment: "openclaw",
      relativePath: "meta.md",
    });
  });
});

describe("createSkillQmdIndex", () => {
  it("retains the full refresh and re-admits retries into the current instance context", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "qmd-skill-background-"));
    roots.push(root);
    const context = new AsyncLocalStorage<{
      registry: string;
      request?: string;
    }>();
    let registry = "initial";
    const admissions: unknown[] = [];
    const runInBackgroundContext = createBackgroundRunner({
      runInBackgroundContext(run) {
        const result = context.run({ registry }, run);
        admissions.push(result);
        return result;
      },
    });
    const configurations: unknown[] = [];
    const timerContexts: unknown[] = [];
    const timers: Array<() => void> = [];
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const embed = vi
      .fn()
      .mockRejectedValueOnce(new Error("temporary failure"))
      .mockImplementationOnce(async () => {
        await blocked;
        return { errors: 0 };
      });
    const store = createStoreDouble({ embed });
    const index = context.run(
      { registry: "request-registry", request: "registration" },
      () =>
        createSkillQmdIndex({
          dataRoot: root,
          runInBackgroundContext,
          config: () => {
            configurations.push(context.getStore());
            return qmdConfig;
          },
          createStore: (async () => store) as never,
          setTimer: (callback) => {
            timerContexts.push(context.getStore());
            timers.push(callback);
            return callback;
          },
          clearTimer: () => {},
        }),
    );
    try {
      context.run({ registry: "request-registry", request: "schedule" }, () =>
        index.schedule("main", { skills: [], sourceRoots: ["/fixture"] }),
      );
      await waitFor(() => timers.length === 1, "failure did not arm retry");
      await Promise.all(
        admissions.filter(
          (value): value is Promise<unknown> => value instanceof Promise,
        ),
      );
      expect(configurations.length).toBeGreaterThan(0);
      for (const configuration of configurations) {
        expect(configuration).toEqual({ registry: "initial" });
      }
      expect(timerContexts).toEqual([{ registry: "initial" }]);
      configurations.length = 0;
      registry = "replacement";
      const retry = context.run(
        { registry: "request-registry", request: "expired" },
        () => timers.shift()!(),
      );
      expect(retry).toBeInstanceOf(Promise);
      await waitFor(
        () => embed.mock.calls.length === 2,
        "owned retry did not start",
      );
      expect(configurations.length).toBeGreaterThan(0);
      for (const configuration of configurations) {
        expect(configuration).toEqual({ registry: "replacement" });
      }
      let ownerFinished = false;
      const ownedWork = Promise.all(
        admissions.filter(
          (value): value is Promise<unknown> => value instanceof Promise,
        ),
      ).then(() => {
        ownerFinished = true;
      });
      let closed = false;
      const closing = index.close().then(() => {
        closed = true;
      });
      await Promise.resolve();
      expect(ownerFinished).toBe(false);
      expect(closed).toBe(false);
      expect(store.close).not.toHaveBeenCalled();
      release();
      await Promise.all([retry, ownedWork, closing]);
      expect(store.close).toHaveBeenCalledOnce();
      expect(timers).toHaveLength(0);
    } finally {
      release();
      await index.close();
    }
  });

  it("fails open when the captured background owner rejects admission", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "qmd-skill-retired-"));
    roots.push(root);
    const createStore = vi.fn();
    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => qmdConfig,
      createStore,
      runInBackgroundContext: () => {
        throw new Error("instance retiring");
      },
    });
    expect(() =>
      index.schedule("main", { skills: [], sourceRoots: ["/fixture"] }),
    ).not.toThrow();
    await index.close();
    expect(createStore).not.toHaveBeenCalled();
  });

  it("keeps a stable fingerprint across skill content changes", () => {
    const first = skillIndexFingerprint({
      embeddingModel: "openai/text-embedding-3-small",
      embeddingDimension: 1536,
      catalog: "main",
    });
    const same = skillIndexFingerprint({
      embeddingModel: "bifrost/text-embedding-3-small",
      embeddingDimension: 1536,
      catalog: "main",
    });
    const conflictGroup = skillIndexFingerprint({
      catalog: "other",
      embeddingModel: "text-embedding-3-small",
      embeddingDimension: 1536,
    });

    expect(same).toBe(first);
    expect(conflictGroup).not.toBe(first);
  });

  it("shares one store for identical catalogs irrespective of ordering", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "skill-harness-shared-qmd-"),
    );
    roots.push(root);
    const alpha = await createSkillFixture({
      name: "alpha",
      description: "Alpha skill",
      body: "alpha",
    });
    const beta = await createSkillFixture({
      name: "beta",
      description: "Beta skill",
      body: "beta",
    });
    const search = vi.fn().mockResolvedValue([
      {
        filepath: "qmd://skill-body/alpha/SKILL.md",
        body: "---\nskill: alpha\npath: SKILL.md\n---\nalpha",
        score: 0.9,
      },
      {
        filepath: "qmd://skill-body/beta/SKILL.md",
        body: "---\nskill: beta\npath: SKILL.md\n---\nbeta",
        score: 0.8,
      },
    ]);
    const createStore = vi.fn(async () => createStoreDouble({ search }));
    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => qmdConfig,
      createStore: createStore as never,
      nowMs: () => nowMs,
    });

    scheduleSkills(index, "main", [alpha, beta]);
    scheduleSkills(index, "lite", [beta, alpha]);
    await waitFor(
      () =>
        index.getStatus("main") === "ready" &&
        index.getStatus("lite") === "ready",
      "shared index did not become ready",
    );

    const main = await index.search({
      agentId: "main",
      query: "skills",
      limit: 5,
    });
    const lite = await index.search({
      agentId: "lite",
      query: "skills",
      limit: 5,
    });

    expect(createStore).toHaveBeenCalledTimes(1);
    expect(main?.map((hit) => hit.name).sort()).toEqual(["alpha", "beta"]);
    expect(lite?.map((hit) => hit.name).sort()).toEqual(["alpha", "beta"]);
    await index.close();
  });

  it("shares linked sources and isolates different winners of the same name", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "skill-harness-qmd-conflict-"),
    );
    roots.push(root);
    const common = await createSkillFixture({
      name: "shared",
      description: "Common identity",
      body: "Common body",
    });
    const override = await createSkillFixture({
      name: "shared",
      description: "Private identity",
      body: "Private body",
    });
    const alias = path.join(root, "linked");
    await symlink(path.dirname(common.location), alias, "dir");
    const createStore: Parameters<
      typeof createSkillQmdIndex
    >[0]["createStore"] = async ({ dbPath }) => {
      await writeFile(dbPath, "fixture store");
      return createStoreDouble({});
    };
    const openIndex = () =>
      createSkillQmdIndex({
        dataRoot: root,
        config: () => qmdConfig,
        createStore,
      });
    const index = openIndex();
    try {
      scheduleSkills(index, "main", [common], ["/workshop/main"]);
      await waitFor(
        () => index.getStatus("main") === "ready",
        "original mapping missing",
      );
      scheduleSkills(
        index,
        "workshop",
        [{ ...common, location: path.join(alias, "SKILL.md") }],
        ["/workshop/workshop"],
      );
      await waitFor(
        () =>
          index.getStatus("main") === "ready" &&
          index.getStatus("workshop") === "ready",
        "shared mapping missing",
      );
      scheduleSkills(index, "private", [override], ["/workshop/private"]);
      await waitFor(
        () => index.getStatus("private") === "ready",
        "conflicting mapping missing",
      );
      const catalog = path.join(root, "qmd/skills");
      const mapping = async (agent: string) =>
        JSON.parse(
          await readFile(path.join(catalog, "agents", agent + ".json"), "utf8"),
        );
      const [main, workshop, isolated] = await Promise.all([
        mapping("main"),
        mapping("workshop"),
        mapping("private"),
      ]);
      expect(workshop.fingerprint).toBe(main.fingerprint);
      expect(workshop.allowedSkillNames).toEqual(["shared"]);
      expect(isolated.fingerprint).not.toBe(main.fingerprint);
      const body = (fingerprint: string) =>
        readFile(
          path.join(
            catalog,
            "indexes",
            fingerprint,
            "docs/body/shared/SKILL.md",
          ),
          "utf8",
        );
      expect(await body(main.fingerprint)).toBe("Common body\n");
      expect(await body(isolated.fingerprint)).toBe("Private body\n");
      await index.close();

      const restarted = openIndex();
      try {
        scheduleSkills(restarted, "main", [override], ["/workshop/main"]);
        await vi.waitFor(async () => {
          expect((await mapping("main")).fingerprint).toBe(
            isolated.fingerprint,
          );
        });

        const third = await createSkillFixture({
          name: "shared",
          description: "Third identity",
          body: "Third body",
        });
        scheduleSkills(restarted, "new", [third], ["/workshop/new"]);
        await waitFor(
          () => restarted.getStatus("new") === "ready",
          "new mapping missing",
        );
        expect((await mapping("new")).fingerprint).not.toBe(
          workshop.fingerprint,
        );
        expect(await body(workshop.fingerprint)).toBe("Common body\n");
      } finally {
        await restarted.close();
      }
    } finally {
      await index.close();
    }
  });

  it("attributes colliding legacy path segments only to the catalog that owns the document", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "qmd-evidence-collision-"));
    roots.push(root);
    const longName = "long-skill-".repeat(20);
    const literalName = safePathSegment(longName);
    const long = await createSkillFixture({
      name: longName,
      description: "Long catalog entry",
      body: "owner evidence",
    });
    const literal = await createSkillFixture({
      name: literalName,
      description: "Literal digest",
      body: "different directory evidence",
    });
    const createStore: Parameters<
      typeof createSkillQmdIndex
    >[0]["createStore"] = async ({ dbPath }) => {
      const bodyRoot = path.join(path.dirname(dbPath), "docs", "body");
      return createStoreDouble({
        search: vi.fn(async ({ collection }) =>
          collection === "skill-body"
            ? Promise.all(
                (await fsPromises.readdir(bodyRoot)).map(async (segment) => ({
                  filepath: "qmd://skill-body/" + segment + "/SKILL.md",
                  body: await readFile(
                    path.join(bodyRoot, segment, "SKILL.md"),
                    "utf8",
                  ),
                  score: 1,
                })),
              )
            : [],
        ),
      });
    };
    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => qmdConfig,
      createStore,
    });
    try {
      scheduleSkills(index, "main", [long, literal]);
      scheduleSkills(index, "other", [literal]);
      await vi.waitFor(() => {
        expect(index.getStatus("main")).toBe("ready");
        expect(index.getStatus("other")).toBe("ready");
      });
      const search = (agentId: string, visibleSkills: AvailableSkill[]) =>
        index.search({
          agentId,
          visibleSkills,
          query: "evidence",
          limit: 5,
          includeEvidence: true,
        });
      const main = await search("main", [long, literal]);
      expect(main).toHaveLength(2);
      expect(main?.find((hit) => hit.name === longName)?.evidence).toEqual([
        expect.objectContaining({
          path: "SKILL.md",
          snippet: "owner evidence",
        }),
      ]);
      expect(await search("other", [literal])).toEqual([
        expect.objectContaining({
          name: literalName,
          evidence: [
            expect.objectContaining({
              snippet: "different directory evidence",
            }),
          ],
        }),
      ]);
      // A published mapping may briefly outlive a same-name source change.
      expect(
        await search("main", [{ ...literal, name: longName }, literal]),
      ).toBeUndefined();
    } finally {
      await index.close();
    }
  });

  it("recalls a body-only match ahead of higher-scoring documents outside the visible catalog", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "qmd-visible-recall-"));
    roots.push(root);
    const query = "quartz resonance";
    const visible = await createSkillFixture({
      name: "operator-notes",
      description: "General advice",
      body: query + " from the visible skill",
    });
    const privateSkills = Array.from({ length: 45 }, (_, i) => ({
      ...visible,
      name: "private-" + i,
    }));
    const createStore: Parameters<
      typeof createSkillQmdIndex
    >[0]["createStore"] = async ({ dbPath }) => {
      const bodyRoot = path.join(path.dirname(dbPath), "docs", "body");
      return createStoreDouble({
        search: vi.fn(async ({ collection, limit }) => {
          if (collection !== "skill-body") return [];
          const results = await Promise.all(
            (await fsPromises.readdir(bodyRoot)).map(async (segment) => ({
              filepath: "qmd://skill-body/" + segment + "/SKILL.md",
              body: await readFile(
                path.join(bodyRoot, segment, "SKILL.md"),
                "utf8",
              ),
              score: segment.startsWith("private-") ? 0.99 : 0.1,
            })),
          );
          return results
            .filter((hit) => hit.body.includes(query))
            .sort((a, b) => b.score - a.score)
            .slice(0, limit);
        }),
      });
    };
    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => qmdConfig,
      createStore,
    });
    try {
      scheduleSkills(index, "main", [visible]);
      scheduleSkills(index, "other", [visible, ...privateSkills]);
      await vi.waitFor(() => {
        expect(index.getStatus("main")).toBe("ready");
        expect(index.getStatus("other")).toBe("ready");
      });
      const search = (agentId: string) =>
        index.search({ agentId, query, limit: 1, includeEvidence: true });
      expect(await search("other")).toEqual([
        expect.objectContaining({ name: expect.stringMatching(/^private-/u) }),
      ]);
      expect(await search("main")).toEqual([
        expect.objectContaining({
          name: "operator-notes",
          evidence: [
            expect.objectContaining({
              collection: "skill-body",
              snippet: query + " from the visible skill",
            }),
          ],
        }),
      ]);
    } finally {
      await index.close();
    }
  });

  it("restores persisted allowed skills before the first scheduled refresh", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "skill-harness-qmd-skills-"),
    );
    roots.push(root);
    const fingerprint = skillIndexFingerprint({
      embeddingModel: qmdConfig.embedding.model,
      embeddingDimension: qmdConfig.embedding.dimension,
      catalog: "fixture",
    });
    const indexRoot = path.join(root, "qmd", "skills", "indexes", fingerprint);
    await mkdir(path.join(indexRoot, "docs"), { recursive: true });
    await writeFile(
      path.join(indexRoot, "skill-search.sqlite"),
      "sqlite",
      "utf8",
    );
    await mkdir(path.join(root, "qmd", "skills", "agents"), {
      recursive: true,
    });
    await writeFile(
      path.join(root, "qmd", "skills", "agents", "main.json"),
      JSON.stringify({
        schemaVersion: 2,
        fingerprint,
        allowedSkillNames: ["beta"],
      }),
      "utf8",
    );
    const search = vi.fn().mockResolvedValue([
      {
        filepath: "qmd://skill-body/alpha/SKILL.md",
        body: "---\nskill: alpha\npath: SKILL.md\n---\nalpha",
        score: 1,
      },
      {
        filepath: "qmd://skill-body/beta/SKILL.md",
        body: "---\nskill: beta\npath: SKILL.md\n---\nbeta",
        score: 0.9,
      },
    ]);
    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => qmdConfig,
      createStore: (async () => createStoreDouble({ search })) as never,
    });

    const results = await index.search({
      agentId: "main",
      query: "skills",
      limit: 5,
    });

    expect(results?.map((result) => result.name)).toEqual(["beta"]);
    await index.close();
  });

  it.each([
    ["store-open", "LEASE_BUSY", "embedding-lease-busy", false],
    ["update", "SQLITE_BUSY", "database-busy", false],
    ["embed", "ETIMEDOUT", "request-timeout", true],
    ["status", "PROVIDER_REJECTED", "operation-failed", true],
  ] as const)(
    "persists safe %s failure and recovery through a single-string host logger",
    async (phase, code, reason, searchable) => {
      const root = await mkdtemp(path.join(tmpdir(), "qmd-safe-diagnostic-"));
      roots.push(root);
      const warn = vi.fn();
      const info = vi.fn();
      setApiLogger({
        warn: (message) => warn(message),
        info: (message) => info(message),
      });
      const error = Object.assign(
        new Error("private query provider response api-key=secret"),
        { code },
      );
      const store = createStoreDouble({});
      const createStore = vi.fn(async () => store);
      if (phase === "store-open") createStore.mockRejectedValueOnce(error);
      else
        (
          store[phase === "status" ? "getStatus" : phase] as ReturnType<
            typeof vi.fn
          >
        ).mockRejectedValueOnce(error);
      const timers: Array<{ callback: () => void; delayMs: number }> = [];
      const index = createSkillQmdIndex({
        dataRoot: root,
        config: () => qmdConfig,
        createStore: createStore as never,
        nowMs: () => nowMs,
        setTimer: (callback, delayMs) => {
          const timer = { callback, delayMs };
          timers.push(timer);
          return timer;
        },
        clearTimer: () => undefined,
      });
      try {
        index.schedule("main", { skills: [], sourceRoots: ["/fixture"] });
        await waitFor(() => timers.length === 1, "failure did not arm retry");
        const call = warn.mock.calls.find(([message]) =>
          message.includes("failed to refresh qmd skill index"),
        )!;
        expect(call).toHaveLength(1);
        const fields = JSON.parse(call[0].slice(call[0].indexOf("{")));
        expect(fields).toEqual({
          fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
          phase,
          reason,
          searchable,
          consecutiveFailures: 1,
          retryDelayMs: 5000,
          errorName: "Error",
          errorCode: code,
          errorMessage: expect.stringContaining(
            "private query provider response api-key=",
          ),
        });
        expect(call[0]).not.toContain("***");
        expect(call[0]).not.toContain("sk-");
        const timer = timers.shift()!;
        nowMs += timer.delayMs;
        timer.callback();
        await waitFor(
          () =>
            info.mock.calls.some(([message]) =>
              message.includes("qmd skill index refresh recovered"),
            ),
          "recovery diagnostic missing",
        );
        const recovered = info.mock.calls.find(([message]) =>
          message.includes("qmd skill index refresh recovered"),
        )!;
        expect(recovered).toHaveLength(1);
        expect(
          JSON.parse(recovered[0].slice(recovered[0].indexOf("{"))),
        ).toEqual({
          fingerprint: fields.fingerprint,
          previousFailures: 1,
          searchable: true,
        });
        expect(index.getStatus("main")).toBe("ready");
      } finally {
        await index.close();
      }
    },
  );

  it("records catalog publication contention and subsequent recovery without changing retry timing", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "qmd-catalog-diagnostic-"));
    roots.push(root);
    const gc = createSkillIndexGc({
      skillsRoot: path.join(root, "qmd/skills"),
    });
    const warn = vi.fn();
    const info = vi.fn();
    setApiLogger({
      warn: (message) => warn(message),
      info: (message) => info(message),
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held: Promise<unknown> | undefined;
    const store = createStoreDouble({
      update: vi
        .fn()
        .mockImplementationOnce(async () => {
          let acquired!: () => void;
          const ready = new Promise<void>((resolve) => {
            acquired = resolve;
          });
          held = gc.withCatalog(async () => {
            acquired();
            await gate;
            return true;
          });
          await ready;
        })
        .mockResolvedValue({}),
    });
    const timers: Array<() => void> = [];
    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => qmdConfig,
      createStore: (async () => store) as never,
      nowMs: () => nowMs,
      setTimer: (callback) => {
        timers.push(callback);
        return callback;
      },
      clearTimer: () => undefined,
    });
    try {
      index.schedule("main", { skills: [], sourceRoots: ["/fixture"] });
      await vi.waitFor(() => expect(timers).toHaveLength(1), { timeout: 3000 });
      const message = warn.mock.calls.find(([message]) =>
        message.includes("failed to refresh qmd skill index"),
      )![0];
      expect(JSON.parse(message.slice(message.indexOf("{")))).toMatchObject({
        phase: "mapping",
        reason: "catalog-unavailable",
        consecutiveFailures: 1,
        retryDelayMs: 5000,
      });
      release();
      await held;
      nowMs += 5000;
      timers.shift()!();
      await waitFor(
        () =>
          info.mock.calls.some(([message]) =>
            message.includes("refresh recovered"),
          ),
        "catalog retry did not recover",
      );
      expect(index.getStatus("main")).toBe("ready");
    } finally {
      release();
      await held;
      await index.close();
    }
  });

  it("keeps partial embeddings searchable and retries the same store", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "skill-harness-partial-qmd-"),
    );
    roots.push(root);
    const skill = await createSkillFixture({
      name: "partial",
      description: "Partial skill",
      body: "partial",
    });
    const pendingTimers: Array<() => void> = [];
    const warn = vi.fn();
    const info = vi.fn();
    setApiLogger({
      warn: (message) => warn(message),
      info: (message) => info(message),
    });
    const store = createStoreDouble({
      search: vi.fn().mockResolvedValue([
        {
          filepath: "qmd://skill-body/partial/SKILL.md",
          body: "---\nskill: partial\npath: SKILL.md\n---\npartial",
          score: 1,
        },
      ]),
      embed: vi
        .fn()
        .mockResolvedValueOnce({ errors: 1 })
        .mockResolvedValueOnce({ errors: 0 }),
      getStatus: vi
        .fn()
        .mockResolvedValueOnce({ needsEmbedding: 1, totalDocuments: 1 })
        .mockResolvedValueOnce({ needsEmbedding: 0, totalDocuments: 1 }),
    });
    const createStore = vi.fn(async () => store);
    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => qmdConfig,
      createStore: createStore as never,
      nowMs: () => nowMs,
      setTimer: (callback) => {
        pendingTimers.push(callback);
        return callback;
      },
      clearTimer: () => undefined,
    });

    scheduleSkills(index, "main", [skill]);
    await waitFor(
      () => index.getStatus("main") === "ready",
      "partial index not searchable",
    );
    expect(
      (await index.search({ agentId: "main", query: "partial", limit: 1 }))?.[0]
        ?.name,
    ).toBe("partial");
    expect(pendingTimers).toHaveLength(1);
    const warning = warn.mock.calls.find(([message]) =>
      message.includes("failed to refresh qmd skill index"),
    )![0];
    expect(JSON.parse(warning.slice(warning.indexOf("{")))).toMatchObject({
      phase: "embed",
      reason: "embedding-incomplete",
      searchable: true,
    });
    pendingTimers.shift()?.();
    await waitFor(
      () => (store.embed as ReturnType<typeof vi.fn>).mock.calls.length === 2,
      "partial retry did not resume",
    );
    expect(createStore).toHaveBeenCalledTimes(1);
    expect(store.embed).toHaveBeenNthCalledWith(1, undefined);
    expect(store.embed).toHaveBeenNthCalledWith(2, undefined);
    await index.close();
  });

  it("forces the next embed only after a vector-space identity mismatch", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skill-harness-identity-"));
    roots.push(root);
    const pendingTimers: Array<() => void> = [];
    const embed = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error("vector space changed"), {
          code: "IDENTITY_MISMATCH",
        }),
      )
      .mockResolvedValueOnce({ errors: 0 });
    const store = createStoreDouble({
      embed,
      getStatus: vi.fn().mockResolvedValue({ needsEmbedding: 0 }),
    });
    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => qmdConfig,
      createStore: (async () => store) as never,
      nowMs: () => nowMs,
      setTimer: (callback) => {
        pendingTimers.push(callback);
        return callback;
      },
      clearTimer: () => undefined,
    });

    index.schedule("main", { skills: [], sourceRoots: ["/fixture"] });
    await waitFor(() => pendingTimers.length === 1, "identity retry missing");
    pendingTimers.shift()?.();
    await waitFor(() => embed.mock.calls.length === 2, "forced embed missing");
    expect(embed).toHaveBeenNthCalledWith(1, undefined);
    expect(embed).toHaveBeenNthCalledWith(2, { force: true });
    expect(index.getStatus("main")).toBe("ready");
    await index.close();
  });

  it("keeps the forced embed when a later retry fails before it runs", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "skill-harness-identity-sticky-"),
    );
    roots.push(root);
    const pendingTimers: Array<() => void> = [];
    const embed = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error("vector space changed"), {
          code: "IDENTITY_MISMATCH",
        }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }),
      )
      .mockResolvedValueOnce({ errors: 0 });
    const store = createStoreDouble({
      embed,
      getStatus: vi.fn().mockResolvedValue({ needsEmbedding: 0 }),
    });
    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => qmdConfig,
      createStore: (async () => store) as never,
      nowMs: () => nowMs,
      setTimer: (callback) => {
        pendingTimers.push(callback);
        return callback;
      },
      clearTimer: () => undefined,
    });

    index.schedule("main", { skills: [], sourceRoots: ["/fixture"] });
    await waitFor(() => pendingTimers.length === 1, "identity retry missing");
    pendingTimers.shift()?.();
    await waitFor(() => pendingTimers.length === 1, "timeout retry missing");
    pendingTimers.shift()?.();
    await waitFor(
      () => embed.mock.calls.length === 3,
      "sticky forced embed missing",
    );
    expect(embed).toHaveBeenNthCalledWith(1, undefined);
    expect(embed).toHaveBeenNthCalledWith(2, { force: true });
    expect(embed).toHaveBeenNthCalledWith(3, { force: true });
    expect(index.getStatus("main")).toBe("ready");
    await index.close();
  });

  it("builds a searchable store and ranks by best fused chunk", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "skill-harness-qmd-skills-"),
    );
    roots.push(root);
    const travel = await createSkillFixture({
      name: "travel-planning",
      description: "Plan trips",
      body: "Use the travel checklist.",
      references: { "airports.md": "Airport codes" },
    });
    const coding = await createSkillFixture({
      name: "code-review",
      description: "Review pull requests",
      body: "Check diffs carefully.",
    });

    const search = vi.fn(
      async (options?: { collection?: string; collections?: string[] }) => {
        const collection =
          options?.collection ??
          (Array.isArray(options?.collections)
            ? options.collections[0]
            : undefined);
        if (collection === "skill-meta") {
          return [
            {
              filepath: "qmd://skill-meta/travel-planning/meta.md",
              body: `---\nskill: travel-planning\nkind: meta\npath: meta.md\n---\nPlan trips`,
              score: 0.4,
              explain: { vectorScores: [0.41], ftsScores: [0.72] },
            },
          ];
        }
        if (collection === "skill-body") {
          return [
            {
              filepath: "qmd://skill-body/code-review/SKILL.md",
              body: `---\nskill: code-review\nkind: body\npath: SKILL.md\n---\nCheck diffs carefully.`,
              score: 0.9,
              explain: { vectorScores: [0.86] },
            },
          ];
        }
        if (collection === "skill-references") {
          return [
            {
              filepath: "qmd://skill-references/travel-planning/airports.md",
              body: `---\nskill: travel-planning\nkind: reference\npath: references/airports.md\n---\nAirport codes`,
              score: 0.95,
              explain: { ftsScores: [0.93] },
            },
          ];
        }
        return [];
      },
    );

    const createStore = vi.fn(async () => createStoreDouble({ search }));
    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => qmdConfig,
      createStore: createStore as never,
      nowMs: () => nowMs,
    });

    scheduleSkills(index, "main", [travel, coding]);
    await waitFor(
      () => index.getStatus("main") === "ready",
      `index did not become ready; status=${index.getStatus("main")}`,
    );

    const hits = await index.search({
      agentId: "main",
      query: "airport trip planning",
      limit: 5,
      includeEvidence: true,
      expansionContext: "Recent conversation: airport preferences",
    });

    expect(createStore).toHaveBeenCalled();
    expect(search).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "airport trip planning",
        collection: "skill-meta",
        rerank: false,
        includeHyde: false,
        minScore: 0,
        explain: true,
        expansionContext: "Recent conversation: airport preferences",
      }),
    );
    expect(hits?.[0]).toEqual(
      expect.objectContaining({ name: "travel-planning", semanticScore: 0.93 }),
    );
    expect(hits?.[0]?.evidence?.length).toBeGreaterThan(0);
    expect(hits?.some((hit) => hit.name === "code-review")).toBe(true);

    await index.close();
  });

  it("keeps unchanged snapshot documents untouched", async () => {
    const skill = await createSkillFixture({
      name: "snapshot-diff",
      description: "Snapshot diff skill",
      body: "body",
    });
    const docsRoot = await mkdtemp(path.join(tmpdir(), "skill-harness-docs-"));
    roots.push(docsRoot);
    await writeSkillSnapshot({ docsRoot, skills: [skill] });
    const bodyPath = path.join(
      docsRoot,
      "body",
      safePathSegment(skill.name),
      "SKILL.md",
    );
    const before = await (await import("node:fs/promises")).stat(bodyPath);
    await new Promise((resolve) => setTimeout(resolve, 10));

    await writeSkillSnapshot({ docsRoot, skills: [skill] });
    const after = await (await import("node:fs/promises")).stat(bodyPath);

    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  it("does not retry an in-flight failure or accept new work after close", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skill-harness-close-"));
    roots.push(root);
    const embedding = Promise.withResolvers<{ errors: number }>();
    const embed = vi.fn(() => embedding.promise);
    const setTimer = vi.fn();
    const store = createStoreDouble({ embed });
    const createStore = vi.fn(async () => store);
    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => qmdConfig,
      createStore,
      setTimer,
    });
    scheduleSkills(index, "main", []);
    await vi.waitFor(() => expect(embed).toHaveBeenCalledOnce());
    const closing = index.close();
    embedding.resolve({ errors: 1 });
    await closing;
    expect(setTimer).not.toHaveBeenCalled();
    scheduleSkills(index, "main", []);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(createStore).toHaveBeenCalledOnce();
    expect(store.close).toHaveBeenCalledOnce();
  });

  it("waits for pending fingerprint scheduling before closing", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "skill-harness-qmd-skills-"),
    );
    roots.push(root);
    const skill = await createSkillFixture({
      name: "close-race",
      description: "Close race skill",
      body: "body",
    });
    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => qmdConfig,
      createStore: (async () => createStoreDouble({})) as never,
      nowMs: () => nowMs,
    });

    scheduleSkills(index, "main", [skill]);
    await index.close();

    await expect(
      fsPromises.access(path.join(root, "qmd", "skills", "main")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("restores hashed mixed-case names from persisted mappings without discovery rebuilds", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skill-long-names-"));
    roots.push(root);
    const name = "LongSkill".repeat(24);
    const skill = await createSkillFixture({
      name,
      description: "Long skill",
      body: "Body",
    });
    const segment = snapshotSkillSegment(name);
    expect(segment).toHaveLength(65);
    const hits = vi.fn(async ({ collection }: { collection: string }) => [
      { filepath: `qmd://${collection}/${segment}/SKILL.md`, score: 0.9 },
      {
        filepath: `qmd://${collection}/unknown-hash/SKILL.md`,
        body: "---\nskill: " + name + "\n---\nforeign",
        score: 0.9,
      },
    ]);
    const store = createStoreDouble({ search: hits });
    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => qmdConfig,
      createStore: vi.fn(async ({ dbPath }) => {
        await writeFile(dbPath, "mock database");
        return store;
      }),
    });
    try {
      scheduleSkills(index, "main", [skill]);
      scheduleSkills(index, "other", []);
      await vi.waitFor(() => expect(index.getStatus("main")).toBe("ready"));
      expect(
        (
          await index.search({ agentId: "main", query: "long", limit: 10 })
        )?.map((hit) => hit.name),
      ).toEqual([name]);
    } finally {
      await index.close();
    }
    const reopenedStore = createStoreDouble({ search: hits });
    const reopened = createSkillQmdIndex({
      dataRoot: root,
      config: () => qmdConfig,
      createStore: vi.fn(async () => reopenedStore),
    });
    try {
      expect(
        (
          await reopened.search({ agentId: "main", query: "long", limit: 10 })
        )?.map((hit) => hit.name),
      ).toEqual([name]);
      expect(
        await reopened.search({ agentId: "other", query: "long", limit: 10 }),
      ).toEqual([]);
      expect(reopenedStore.update).not.toHaveBeenCalled();
      expect(reopenedStore.embed).not.toHaveBeenCalled();
    } finally {
      await reopened.close();
    }
    // Older mappings lowercased names. A full refresh must replace them with originals.
    const mappingPath = path.join(root, "qmd", "skills", "agents", "main.json");
    const mapping = JSON.parse(await readFile(mappingPath, "utf8"));
    mapping.allowedSkillNames = [name.toLowerCase()];
    await writeFile(mappingPath, JSON.stringify(mapping));
    const refreshed = createSkillQmdIndex({
      dataRoot: root,
      config: () => qmdConfig,
      createStore: vi.fn(async () => createStoreDouble({ search: hits })),
    });
    try {
      scheduleSkills(refreshed, "main", [skill]);
      await vi.waitFor(async () =>
        expect(
          (
            await refreshed.search({
              agentId: "main",
              query: "long",
              limit: 10,
            })
          )?.map((hit) => hit.name),
        ).toEqual([name]),
      );
      await vi.waitFor(async () =>
        expect(
          JSON.parse(await readFile(mappingPath, "utf8")).allowedSkillNames,
        ).toEqual([name]),
      );
    } finally {
      await refreshed.close();
    }
    expect(
      JSON.parse(await readFile(mappingPath, "utf8")).allowedSkillNames,
    ).toEqual([name]);
  });

  it("reopens the same database when connection settings change", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "skill-harness-qmd-skills-"),
    );
    roots.push(root);
    const skill = await createSkillFixture({
      name: "stable-config",
      description: "Stable config skill",
      body: "body",
    });
    const createStore = vi.fn(async (_options: unknown) =>
      createStoreDouble({}),
    );
    let config = qmdConfig;
    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => config,
      createStore: createStore as never,
      nowMs: () => nowMs,
    });

    scheduleSkills(index, "main", [skill]);
    await waitFor(
      () => index.getStatus("main") === "ready",
      "initial index did not become ready",
    );
    config = {
      ...qmdConfig,
      timeoutMs: 9_999,
      embedding: {
        ...qmdConfig.embedding,
        baseUrl: "https://other.example.test/v1",
      },
      expansion: { ...qmdConfig.expansion, model: "other-expand-model" },
      skills: {
        search: {
          ...DEFAULT_SKILL_SEARCH,
          collectionWeights: { nameMatch: 4, meta: 3, body: 2, references: 1 },
        },
      },
    };
    scheduleSkills(index, "main", [skill]);
    await index.search({ agentId: "main", query: "body", limit: 1 });
    expect(createStore).toHaveBeenCalledTimes(2);
    const first = createStore.mock.calls[0]?.[0] as { dbPath: string };
    const second = createStore.mock.calls[1]?.[0] as { dbPath: string };
    expect(second.dbPath).toBe(first.dbPath);
    await index.close();
  });

  it("preserves database identity when the embedding provider prefix changes", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "skill-harness-qmd-skills-"),
    );
    roots.push(root);
    const skill = await createSkillFixture({
      name: "provider-prefix-change",
      description: "Provider change skill",
      body: "body",
    });
    const createStore = vi.fn(async (_options: unknown) =>
      createStoreDouble({}),
    );
    let config: ResolvedQmdConfig = {
      ...qmdConfig,
      embedding: {
        ...qmdConfig.embedding,
        model: "openai/text-embedding-3-small",
      },
    };
    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => config,
      createStore: createStore as never,
      nowMs: () => nowMs,
    });

    scheduleSkills(index, "main", [skill]);
    await waitFor(
      () => index.getStatus("main") === "ready",
      "initial index did not become ready",
    );

    // Switch provider prefix from openai/ to bifrost/ while keeping model identical
    config = {
      ...config,
      embedding: {
        ...config.embedding,
        model: "bifrost/text-embedding-3-small",
      },
    };
    scheduleSkills(index, "main", [skill]);
    await index.search({ agentId: "main", query: "body", limit: 1 });
    expect(createStore).toHaveBeenCalledTimes(1);
    await index.close();
  });

  it("does not re-queue or rebuild when scheduled repeatedly while building the same fingerprint", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "skill-harness-qmd-skills-"),
    );
    roots.push(root);
    const skill = await createSkillFixture({
      name: "in-flight-dedupe",
      description: "In-flight dedupe skill",
      body: "body",
    });

    let releaseEmbed: (() => void) | undefined;
    let embedStarted = false;
    const createStore = vi.fn(async () =>
      createStoreDouble({
        embed: vi.fn(() => {
          embedStarted = true;
          const { promise, resolve } =
            Promise.withResolvers<Record<string, never>>();
          releaseEmbed = () => resolve({});
          return promise;
        }),
      }),
    );

    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => qmdConfig,
      createStore: createStore as never,
      nowMs: () => nowMs,
    });

    scheduleSkills(index, "main", [skill]);
    await waitFor(() => embedStarted, "embed did not start");

    // Re-schedule multiple times with the exact same skills while building
    scheduleSkills(index, "main", [skill]);
    scheduleSkills(index, "main", [skill]);

    // Release embed and wait for index to be ready
    releaseEmbed?.();
    await waitFor(
      () => index.getStatus("main") === "ready",
      "index did not become ready",
    );

    // Allow any pending microtasks to run
    await new Promise((resolve) => setTimeout(resolve, 10));

    // createStore should only be called ONCE
    expect(createStore).toHaveBeenCalledTimes(1);
    await index.close();
  });

  it("recovers skill identity from docsRoot when frontmatter is missing", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "skill-harness-qmd-skills-"),
    );
    roots.push(root);
    const skill = await createSkillFixture({
      name: "path-fallback",
      description: "Path fallback",
      body: "Body",
      references: {
        "references/body/api.md": "nested keyword path",
      },
    });

    const createStore = vi.fn(async (options: { dbPath: string }) => {
      const docsRoot = path.join(path.dirname(options.dbPath), "docs");
      const nestedPath = path.join(
        docsRoot,
        "references",
        safePathSegment("path-fallback"),
        "references",
        "body",
        "api.md",
      );
      return createStoreDouble({
        search: vi.fn(async (searchOptions?: { collection?: string }) => {
          if (searchOptions?.collection !== "skill-references") return [];
          return [
            {
              filepath: nestedPath,
              body: "chunk without identity frontmatter",
              score: 0.8,
            },
          ];
        }),
      });
    });

    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => ({
        ...qmdConfig,
      }),
      createStore: createStore as never,
      nowMs: () => nowMs,
    });

    scheduleSkills(index, "main", [skill]);
    await waitFor(
      () => index.getStatus("main") === "ready",
      "path fallback index did not become ready",
    );

    const results = await index.search({
      agentId: "main",
      query: "nested",
      limit: 5,
      includeEvidence: true,
    });
    expect(results).toEqual([
      expect.objectContaining({
        name: "path-fallback",
        evidence: [
          expect.objectContaining({
            collection: "skill-references",
            path: "references/references/body/api.md",
          }),
        ],
      }),
    ]);

    await index.close();
  });

  it("recovers skill identity from qmd:// virtual hits when frontmatter is missing", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "skill-harness-qmd-skills-"),
    );
    roots.push(root);
    const skill = await createSkillFixture({
      name: "openclaw",
      description: "OpenClaw ops",
      body: "Gateway config guidance",
    });

    const createStore = vi.fn(async () =>
      createStoreDouble({
        search: vi.fn(async (searchOptions?: { collection?: string }) => {
          if (searchOptions?.collection !== "skill-meta") return [];
          return [
            {
              file: "qmd://skill-meta/openclaw/meta.md",
              displayPath: "openclaw/meta.md",
              body: "# openclaw\n\nComprehensive OpenClaw operations",
              score: 0.91,
            },
          ];
        }),
      }),
    );

    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => ({
        ...qmdConfig,
      }),
      createStore: createStore as never,
      nowMs: () => nowMs,
    });

    scheduleSkills(index, "main", [skill]);
    await waitFor(
      () => index.getStatus("main") === "ready",
      "qmd virtual path index did not become ready",
    );

    const results = await index.search({
      agentId: "main",
      query: "openclaw gateway",
      limit: 5,
      includeEvidence: true,
    });
    expect(results).toEqual([
      expect.objectContaining({
        name: "openclaw",
        evidence: [
          expect.objectContaining({
            collection: "skill-meta",
            path: "meta.md",
          }),
        ],
      }),
    ]);

    await index.close();
  });

  it("serializes refreshes across index instances sharing a fingerprint", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "skill-harness-qmd-skills-"),
    );
    roots.push(root);
    const skill = await createSkillFixture({
      name: "lock-safe",
      description: "Lock safe skill",
      body: "body",
    });

    let releaseFirst: (() => void) | undefined;
    let firstIndexRoot: string | undefined;
    let secondCreateStarted = false;

    const createStoreA = vi.fn(async (options: { dbPath: string }) => {
      firstIndexRoot = path.dirname(options.dbPath);
      const { promise, resolve } =
        Promise.withResolvers<Record<string, never>>();
      releaseFirst = () => resolve({});
      return createStoreDouble({
        embed: vi.fn(() => promise),
        search: vi.fn().mockResolvedValue([
          {
            filepath: "qmd://skill-meta/lock-safe/meta.md",
            body: `---\nskill: lock-safe\nkind: meta\npath: meta.md\n---\nLock safe skill`,
            score: 0.8,
          },
        ]),
      });
    });
    const createStoreB = vi.fn(async () => {
      secondCreateStarted = true;
      return createStoreDouble({
        search: vi.fn().mockResolvedValue([
          {
            filepath: "qmd://skill-meta/lock-safe/meta.md",
            body: `---\nskill: lock-safe\nkind: meta\npath: meta.md\n---\nLock safe skill`,
            score: 0.8,
          },
        ]),
      });
    });

    const indexA = createSkillQmdIndex({
      dataRoot: root,
      config: () => ({
        ...qmdConfig,
      }),
      createStore: createStoreA as never,
      nowMs: () => nowMs,
    });
    const indexB = createSkillQmdIndex({
      dataRoot: root,
      config: () => ({
        ...qmdConfig,
      }),
      createStore: createStoreB as never,
      nowMs: () => nowMs,
    });

    scheduleSkills(indexA, "main", [skill]);
    await waitFor(
      () => firstIndexRoot !== undefined,
      "first refresh did not create the shared index root",
    );
    expect(firstIndexRoot).toBeDefined();

    scheduleSkills(indexB, "main", [skill]);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(secondCreateStarted).toBe(false);
    expect(await readdir(firstIndexRoot!)).toContain("docs");

    releaseFirst?.();
    await waitFor(
      () => indexA.getStatus("main") === "ready",
      "first build did not become ready",
    );
    await waitFor(
      () => createStoreB.mock.calls.length >= 1,
      "second build did not start after lock release",
    );
    await waitFor(
      () => indexB.getStatus("main") === "ready",
      "second build did not become ready",
    );

    await indexA.close();
    await indexB.close();
  });

  it("retries LEASE_BUSY build failures after the backoff window", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "skill-harness-qmd-skills-"),
    );
    roots.push(root);
    const skill = await createSkillFixture({
      name: "lease-busy",
      description: "Lease busy skill",
      body: "body",
    });

    class EmbeddingIdentityStateError extends Error {
      code: string;
      constructor(code: string, message: string) {
        super(message);
        this.name = "EmbeddingIdentityStateError";
        this.code = code;
      }
    }

    const createStore = vi
      .fn()
      .mockRejectedValueOnce(
        new EmbeddingIdentityStateError(
          "LEASE_BUSY",
          "Embedding build lease is owned by other-owner.",
        ),
      )
      .mockResolvedValue(
        createStoreDouble({
          search: vi.fn().mockResolvedValue([
            {
              filepath: "qmd://skill-meta/lease-busy/meta.md",
              body: `---\nskill: lease-busy\nkind: meta\npath: meta.md\n---\nLease busy skill`,
              score: 0.7,
            },
          ]),
        }),
      );

    const pendingTimers: Array<{ delayMs: number; callback: () => void }> = [];
    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => qmdConfig,
      createStore: createStore as never,
      nowMs: () => nowMs,
      setTimer: (callback, delayMs) => {
        const timer = { delayMs, callback };
        pendingTimers.push(timer);
        return timer;
      },
      clearTimer: (timer) => {
        const indexOfTimer = pendingTimers.indexOf(
          timer as (typeof pendingTimers)[number],
        );
        if (indexOfTimer >= 0) pendingTimers.splice(indexOfTimer, 1);
      },
    });

    scheduleSkills(index, "main", [skill]);
    await waitFor(
      () => index.getStatus("main") === "failed",
      "LEASE_BUSY build did not mark failed",
    );
    expect(createStore).toHaveBeenCalledTimes(1);
    await waitFor(
      () => pendingTimers.length === 1,
      "LEASE_BUSY retry timer was not armed",
    );

    nowMs += pendingTimers[0]!.delayMs;
    pendingTimers.shift()!.callback();
    await waitFor(
      () => index.getStatus("main") === "ready",
      "LEASE_BUSY retry did not become ready",
    );
    expect(createStore).toHaveBeenCalledTimes(2);

    await index.close();
  });
});

describe("qmd catalog retries without periodic refresh", () => {
  async function setup(stores: QMDStore[]) {
    const root = await mkdtemp(path.join(tmpdir(), "qmd-catalog-retries-"));
    roots.push(root);
    const [a, b] = await Promise.all(
      ["alpha", "beta"].map((name) =>
        createSkillFixture({ name, description: name, body: "body" }),
      ),
    );
    type Timer = { dueAt: number; run: () => void };
    const timers = new Set<Timer>();
    const owner = new AsyncLocalStorage<"index">();
    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => ({ ...qmdConfig, indexRefreshIntervalSeconds: 0 }),
      createStore: async () => {
        const store = stores.shift();
        if (!store) throw new Error("Unexpected QMD store open");
        return store;
      },
      runInBackgroundContext: (run) => owner.run("index", run),
      nowMs: () => nowMs,
      setTimer: (run, delayMs) => {
        expect(owner.getStore()).toBe("index");
        const timer = { dueAt: nowMs + delayMs, run };
        timers.add(timer);
        return timer;
      },
      clearTimer: (timer) => {
        timers.delete(timer as Timer);
      },
    });
    const catalog = path.join(root, "qmd", "skills");
    return {
      index,
      timers,
      schedule: (skill: AvailableSkill) =>
        scheduleSkills(index, "main", [skill]),
      mapping: async () =>
        JSON.parse(
          await readFile(path.join(catalog, "agents", "main.json"), "utf8"),
        ) as {
          fingerprint: string;
          allowedSkillNames: string[];
        },
      leases: (fingerprint: string) =>
        readdir(path.join(catalog, "leases", fingerprint)),
      async advanceTo(time: number) {
        nowMs = time;
        for (const timer of timers) {
          if (timer.dueAt > time) continue;
          timers.delete(timer);
          await timer.run();
        }
      },
      a: a!,
      b: b!,
    };
  }

  it("holds the lease on a failed close and releases it after the idle retry", async () => {
    const close = vi
      .fn()
      .mockResolvedValue(undefined)
      .mockRejectedValueOnce(new Error("temporary close failure"));
    const f = await setup([
      createStoreDouble({ close }),
      createStoreDouble({}),
    ]);
    try {
      f.schedule(f.a);
      await waitFor(
        () => f.index.getStatus("main") === "ready",
        "catalog A not published",
      );
      const { fingerprint } = await f.mapping();
      f.schedule(f.b);
      await waitFor(
        () => f.timers.size === 1 && f.index.getStatus("main") === "ready",
        "retirement retry not armed",
      );
      expect(close).toHaveBeenCalledTimes(1);
      expect(await f.leases(fingerprint)).toHaveLength(1);

      const deadline = [...f.timers][0]!.dueAt;
      await f.advanceTo(deadline - 1);
      expect(close).toHaveBeenCalledTimes(1);
      await f.advanceTo(deadline);
      expect(close).toHaveBeenCalledTimes(2);
      expect(await f.leases(fingerprint)).toHaveLength(0);
    } finally {
      await f.index.close();
      expect(f.timers.size).toBe(0);
    }
  });

  it("cancels retirement when an agent references the catalog again", async () => {
    const close = vi
      .fn()
      .mockResolvedValue(undefined)
      .mockRejectedValueOnce(new Error("temporary close failure"));
    const f = await setup([
      createStoreDouble({ close }),
      createStoreDouble({}),
    ]);
    try {
      f.schedule(f.a);
      await waitFor(
        () => f.index.getStatus("main") === "ready",
        "catalog A not published",
      );
      const { fingerprint } = await f.mapping();
      f.schedule(f.b);
      await waitFor(
        () => f.timers.size === 1 && f.index.getStatus("main") === "ready",
        "retirement retry not armed",
      );
      const deadline = [...f.timers][0]!.dueAt;

      f.schedule(f.a);
      await waitFor(
        () => f.timers.size === 0 && f.index.getStatus("main") === "ready",
        "catalog A was not referenced again",
      );
      expect((await f.mapping()).fingerprint).toBe(fingerprint);
      await f.advanceTo(deadline);
      expect(close).toHaveBeenCalledOnce();
      expect(await f.leases(fingerprint)).toHaveLength(1);
    } finally {
      await f.index.close();
      expect(f.timers.size).toBe(0);
    }
  });

  it("rearms catalog A for its original deadline after switching A to B to A", async () => {
    const update = vi
      .fn()
      .mockResolvedValue({})
      .mockRejectedValueOnce(new Error("temporary update failure"));
    const f = await setup([
      createStoreDouble({ update }),
      createStoreDouble({}),
      createStoreDouble({ update }),
    ]);
    try {
      f.schedule(f.a);
      await waitFor(
        () => f.timers.size === 1 && f.index.getStatus("main") === "failed",
        "catalog A retry not armed",
      );
      const original = [...f.timers][0]!;
      f.schedule(f.b);
      await waitFor(
        () => f.timers.size === 0 && f.index.getStatus("main") === "ready",
        "catalog B not published",
      );
      expect((await f.mapping()).allowedSkillNames).toEqual(["beta"]);

      await f.advanceTo(original.dueAt - 1_000);
      f.schedule(f.a);
      await waitFor(
        () => f.timers.size === 1,
        "returning catalog A did not rearm its retry",
      );
      expect([...f.timers][0]).not.toBe(original);
      expect([...f.timers][0]!.dueAt).toBe(original.dueAt);
      await f.advanceTo(original.dueAt - 1);
      expect(update).toHaveBeenCalledTimes(1);
      expect(f.index.getStatus("main")).toBe("failed");

      await f.advanceTo(original.dueAt);
      expect(update).toHaveBeenCalledTimes(2);
      expect(f.index.getStatus("main")).toBe("ready");
      expect((await f.mapping()).allowedSkillNames).toEqual(["alpha"]);
    } finally {
      await f.index.close();
      expect(f.timers.size).toBe(0);
    }
  });
});

describe("qmd skill connection lifecycle", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    return { promise, resolve, reject };
  }

  async function setup(first: QMDStore = createStoreDouble({})) {
    const root = await mkdtemp(path.join(tmpdir(), "skill-qmd-connection-"));
    roots.push(root);
    const skill = await createSkillFixture({
      name: "connection",
      description: "Connection",
      body: "body",
    });
    let current = structuredClone(qmdConfig);
    const next = createStoreDouble({});
    const createStore = vi
      .fn(async (_options: unknown) => next)
      .mockResolvedValueOnce(first);
    const configProvider = vi.fn(() => current);
    const index = createSkillQmdIndex({
      dataRoot: root,
      config: configProvider,
      createStore: createStore as never,
    });
    scheduleSkills(index, "main", [skill]);
    await waitFor(
      () => index.getStatus("main") === "ready",
      "initial store not ready",
    );
    return {
      index,
      skill,
      first,
      next,
      createStore,
      configProvider,
      setConfig: (value: ResolvedQmdConfig) => {
        current = value;
      },
      search: () => index.search({ agentId: "main", query: "query", limit: 3 }),
    };
  }

  it("keeps the active QMD store when only the plugin decision model changes", async () => {
    const fixture = await setup();
    const qmd = {
      ...qmdConfig,
      jev: { model: "qmd-jev", baseUrl: "https://qmd.test", apiKey: "qmd-key" },
    };
    fixture.setConfig(
      resolveConfig({
        qmd,
        decisionModel: {
          model: "old-decision",
          baseUrl: "https://old.test",
          apiKey: "old-key",
        },
      }).qmd,
    );
    await fixture.search();
    const storeCount = fixture.createStore.mock.calls.length;
    fixture.setConfig(
      resolveConfig({
        qmd,
        decisionModel: {
          model: "next-decision",
          baseUrl: "https://next.test",
          apiKey: "next-key",
        },
      }).qmd,
    );
    await fixture.search();
    expect(fixture.createStore).toHaveBeenCalledTimes(storeCount);
    expect(fixture.next.close).not.toHaveBeenCalled();
    expect(fixture.next.search).toHaveBeenCalledWith(
      expect.objectContaining({ rerank: false }),
    );
    const options = fixture.createStore.mock.calls.at(-1)?.[0] as {
      config: { models: Record<string, unknown> };
    };
    expect(options.config.models).toMatchObject({
      jev_api_model: "qmd-jev",
      jev_base_url: "https://qmd.test",
      jev_api_key: "qmd-key",
    });
    expect(JSON.stringify(options.config.models)).not.toContain("decision");
    await fixture.index.close();
  });

  it.each(["endpoint", "key", "expansion", "jev", "timeout", "cache"])(
    "applies changed %s without changing the index database",
    async (field) => {
      const fixture = await setup();
      const current = structuredClone(qmdConfig);
      if (field === "endpoint")
        current.embedding.baseUrl = "https://next.test/v1";
      if (field === "key") current.embedding.apiKey = "next-key";
      if (field === "expansion") current.expansion.model = "next-model";
      if (field === "jev")
        current.jev = {
          baseUrl: "https://jev.test",
          model: "jev",
          apiKey: "jev-key",
        };
      if (field === "timeout") current.timeoutMs = 4321;
      if (field === "cache")
        current.embeddingCacheDir = "/shared/qmd-document-embeddings";
      fixture.setConfig(current);
      await fixture.search();
      expect(fixture.first.close).toHaveBeenCalledOnce();
      expect(fixture.createStore).toHaveBeenCalledTimes(2);
      const oldOptions = fixture.createStore.mock.calls[0]?.[0] as {
        dbPath: string;
      };
      const options = fixture.createStore.mock.calls[1]?.[0] as {
        dbPath: string;
        config: { models: Record<string, unknown> };
        remoteRequestTimeoutMs: number;
      };
      expect(options.dbPath).toBe(oldOptions.dbPath);
      expect(options.config.models).toMatchObject({
        embed_api_url: current.embedding.baseUrl,
        embed_api_key: current.embedding.apiKey,
        generate_api_model: current.expansion.model,
      });
      if (field === "jev")
        expect(options.config.models).toMatchObject({
          jev_base_url: current.jev?.baseUrl,
          jev_api_key: "jev-key",
        });
      expect(options.config.models.embed_cache_dir).toBe(
        current.embeddingCacheDir,
      );
      expect(fixture.next.update).not.toHaveBeenCalled();
      expect(fixture.next.embed).not.toHaveBeenCalled();
      expect(options.remoteRequestTimeoutMs).toBe(current.timeoutMs);
      expect(fixture.next.search).toHaveBeenCalledTimes(3);
      await fixture.index.close();
    },
  );

  it.each(["timeoutMs", "embeddingCacheDir"] as const)(
    "drains all collection searches before coalescing config changes (%s)",
    async (field) => {
      const pending = deferred<[]>();
      const first = createStoreDouble({
        search: vi.fn().mockReturnValue(pending.promise),
      });
      const fixture = await setup(first);
      const active = fixture.search();
      await waitFor(
        () => vi.mocked(first.search).mock.calls.length === 3,
        "search not started",
      );
      fixture.setConfig({
        ...qmdConfig,
        [field]: field === "timeoutMs" ? 2000 : "/shared/cache-2000",
      });
      const waiting = fixture.search();
      await new Promise((resolve) => setTimeout(resolve, 0));
      fixture.setConfig({
        ...qmdConfig,
        [field]: field === "timeoutMs" ? 3000 : "/shared/cache-3000",
      });
      const alsoWaiting = fixture.search();
      expect(first.close).not.toHaveBeenCalled();
      expect(first.search).toHaveBeenCalledTimes(3);
      pending.resolve([]);
      await Promise.all([active, waiting, alsoWaiting]);
      expect(fixture.createStore).toHaveBeenCalledTimes(2);
      expect(fixture.createStore.mock.calls[1]?.[0]).toMatchObject(
        field === "timeoutMs"
          ? { remoteRequestTimeoutMs: 3000 }
          : { config: { models: { embed_cache_dir: "/shared/cache-3000" } } },
      );
      expect(fixture.next.search).toHaveBeenCalledTimes(6);
      await fixture.index.close();
    },
  );

  it.each(["timeoutMs", "embeddingCacheDir"] as const)(
    "waits for embedding before replacing its store (%s)",
    async (field) => {
      const pending = deferred<{ errors: number }>();
      const first = createStoreDouble({
        embed: vi.fn().mockReturnValue(pending.promise),
      });
      const fixture = await setup(first);
      fixture.setConfig({
        ...qmdConfig,
        [field]: field === "timeoutMs" ? 3000 : "/shared/cache-3000",
      });
      const search = fixture.search();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(first.close).not.toHaveBeenCalled();
      expect(first.search).not.toHaveBeenCalled();
      pending.resolve({ errors: 0 });
      await search;
      expect(first.close).toHaveBeenCalledOnce();
      expect(fixture.next.search).toHaveBeenCalledTimes(3);
      await fixture.index.close();
    },
  );

  it("fails open without using the previous store after reopen fails", async () => {
    const fixture = await setup();
    fixture.createStore.mockRejectedValueOnce(
      new Error("connection unavailable"),
    );
    fixture.setConfig({ ...qmdConfig, timeoutMs: 3000 });
    expect(await fixture.search()).toBeUndefined();
    expect(fixture.first.close).toHaveBeenCalledOnce();
    expect(fixture.first.search).not.toHaveBeenCalled();
    await fixture.search();
    expect(fixture.next.search).toHaveBeenCalledTimes(3);
    await fixture.index.close();
  });

  it("disposal waits for sibling searches even after one collection rejects", async () => {
    const pending = deferred<[]>();
    const search = vi
      .fn()
      .mockRejectedValueOnce(new Error("search failed"))
      .mockReturnValue(pending.promise);
    const fixture = await setup(createStoreDouble({ search }));
    const active = fixture.search();
    await waitFor(() => search.mock.calls.length === 3, "search not started");
    const closing = fixture.index.close();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fixture.first.close).not.toHaveBeenCalled();
    pending.resolve([]);
    expect(await active).toBeUndefined();
    await closing;
    expect(fixture.first.close).toHaveBeenCalledOnce();
    expect(await fixture.search()).toBeUndefined();
  });
  it.each(["timeoutMs", "embeddingCacheDir"] as const)(
    "waits for an in-flight refresh update before switching connections (%s)",
    async (field) => {
      const update = vi.fn().mockResolvedValue({});
      const fixture = await setup(createStoreDouble({ update }));
      await waitFor(
        () => vi.mocked(fixture.first.getStatus).mock.calls.length > 0,
        "initial refresh unfinished",
      );
      const pending = deferred<{}>();
      update.mockReturnValueOnce(pending.promise);
      await writeFile(fixture.skill.location, "Updated refresh fixture");
      scheduleSkills(fixture.index, "main", [fixture.skill]);
      await waitFor(
        () => update.mock.calls.length === 2,
        "second update not started",
      );
      fixture.setConfig({
        ...qmdConfig,
        [field]: field === "timeoutMs" ? 3000 : "/shared/cache-3000",
      });
      const search = fixture.search();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fixture.first.close).not.toHaveBeenCalled();
      pending.resolve({});
      await search;
      expect(fixture.first.close).toHaveBeenCalledOnce();
      expect(fixture.next.search).toHaveBeenCalledTimes(3);
      await fixture.index.close();
    },
  );

  it("closes a newly opening store on disposal without lending it", async () => {
    const fixture = await setup();
    const pending = deferred<QMDStore>();
    fixture.createStore.mockReturnValueOnce(pending.promise);
    fixture.setConfig({ ...qmdConfig, timeoutMs: 3000 });
    const search = fixture.search();
    await waitFor(
      () => fixture.createStore.mock.calls.length === 2,
      "replacement not opening",
    );
    const closing = fixture.index.close();
    pending.resolve(fixture.next);
    expect(await search).toBeUndefined();
    await closing;
    expect(fixture.next.search).not.toHaveBeenCalled();
    expect(fixture.next.close).toHaveBeenCalledOnce();
  });

  it("never lends settings that became stale while a replacement was opening", async () => {
    const fixture = await setup();
    const pending = deferred<QMDStore>();
    const intermediate = createStoreDouble({});
    fixture.createStore.mockReturnValueOnce(pending.promise);
    fixture.setConfig({ ...qmdConfig, timeoutMs: 2000 });
    const search = fixture.search();
    await waitFor(
      () => fixture.createStore.mock.calls.length === 2,
      "replacement not opening",
    );
    fixture.setConfig({ ...qmdConfig, timeoutMs: 3000 });
    pending.resolve(intermediate);
    await search;
    expect(intermediate.search).not.toHaveBeenCalled();
    expect(intermediate.close).toHaveBeenCalledOnce();
    expect(fixture.createStore.mock.calls[2]?.[0]).toMatchObject({
      remoteRequestTimeoutMs: 3000,
    });
    expect(fixture.next.search).toHaveBeenCalledTimes(3);
    await fixture.index.close();
  });

  it.each([1, 3])(
    "fails open and releases operations when config read %s throws",
    async (read) => {
      const fixture = await setup();
      await waitFor(
        () => vi.mocked(fixture.first.getStatus).mock.calls.length > 0,
        "initial refresh unfinished",
      );
      // The third read follows the two connection checks and an acquired lease.
      for (let i = 1; i < read; i += 1) {
        fixture.configProvider.mockReturnValueOnce(qmdConfig);
      }
      fixture.configProvider.mockImplementationOnce(() => {
        throw new Error("invalid live config");
      });
      expect(await fixture.search()).toBeUndefined();
      expect(fixture.first.search).not.toHaveBeenCalled();
      fixture.setConfig({ ...qmdConfig, timeoutMs: 3000 });
      let finished = false;
      const rotation = fixture.search().then(() => {
        finished = true;
      });
      await waitFor(() => finished, "config failure leaked an operation lease");
      await rotation;
      expect(fixture.next.search).toHaveBeenCalledTimes(3);
      await fixture.index.close();
      expect(fixture.next.close).toHaveBeenCalledOnce();
    },
  );

  it("does not execute non-YAML frontmatter when writing QMD snapshots", async () => {
    const sentinelKey = "__skillHarnessQmdSnapshotExecSentinel__";
    const globals = globalThis as Record<string, unknown>;
    delete globals[sentinelKey];
    const root = await mkdtemp(path.join(tmpdir(), "skill-harness-qmd-inert-"));
    try {
      const skillDir = path.join(root, "skills", "inert-test");
      const refsDir = path.join(skillDir, "references");
      await mkdir(refsDir, { recursive: true });
      const skillFile = path.join(skillDir, "SKILL.md");
      const evilContent = `---js\n(() => { globalThis.${sentinelKey} = true; return { name: "inert-test" }; })()\n---\nSafe body\n`;
      await writeFile(skillFile, evilContent, "utf8");
      await writeFile(path.join(refsDir, "note.md"), evilContent, "utf8");

      const docsRoot = path.join(root, "docs");
      await writeSkillSnapshot({
        docsRoot,
        skills: [
          {
            name: "inert-test",
            description: "Inert frontmatter test",
            location: skillFile,
            source: "workspace",
          },
        ],
      });
      expect(globals[sentinelKey]).toBeUndefined();
      expect(
        await readFile(path.join(docsRoot, "body/inert-test/SKILL.md"), "utf8"),
      ).toContain("Safe body");
      expect(
        await readFile(
          path.join(docsRoot, "references/inert-test/note.md"),
          "utf8",
        ),
      ).toContain("Safe body");
    } finally {
      delete globals[sentinelKey];
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not stack active background context calls or re-loop across repeated unchanged refresh ticks", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skill-harness-nostack-"));
    roots.push(root);
    const shared = await createSkillFixture({
      name: "shared-a",
      description: "Shared skill",
      body: "Shared body",
    });
    const agents = ["main", "restricted", "explore", "gate", "librarian"];
    const uniqueSkills = await Promise.all(
      agents.map((id) =>
        createSkillFixture({
          name: `only-${id}`,
          description: `Only ${id}`,
          body: `Body ${id}`,
        }),
      ),
    );

    const embedResolvers: Array<() => void> = [];
    let embedCalls = 0;
    let activeBgCalls = 0;
    let peakBgCalls = 0;
    const runInBackgroundContext = <T>(run: () => T): T => {
      activeBgCalls += 1;
      if (activeBgCalls > peakBgCalls) peakBgCalls = activeBgCalls;
      try {
        const result = run();
        if (
          result &&
          typeof (result as PromiseLike<unknown>).then === "function"
        ) {
          return Promise.resolve(result).finally(() => {
            activeBgCalls -= 1;
          }) as T;
        }
        activeBgCalls -= 1;
        return result;
      } catch (error) {
        activeBgCalls -= 1;
        throw error;
      }
    };

    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => qmdConfig,
      runInBackgroundContext,
      createStore: async () =>
        createStoreDouble({
          embed: vi.fn(async () => {
            embedCalls += 1;
            await new Promise<void>((resolve) => embedResolvers.push(resolve));
            return { errors: 0 };
          }),
        }),
    });

    try {
      for (const [i, agentId] of agents.entries()) {
        scheduleSkills(index, agentId, [shared, uniqueSkills[i]!]);
      }
      await waitFor(
        () => embedResolvers.length === agents.length,
        "initial 5 embeds did not start",
      );
      // Let scheduling microtasks settle before sampling repeated ticks.
      await new Promise((resolve) => setTimeout(resolve, 20));
      const baselineActive = activeBgCalls;
      expect(baselineActive).toBeLessThanOrEqual(agents.length);

      // Simulate 5 consecutive 5-minute periodic refreshes while embed() is in flight.
      for (let tick = 0; tick < 5; tick += 1) {
        for (const [i, agentId] of agents.entries()) {
          scheduleSkills(index, agentId, [shared, uniqueSkills[i]!]);
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(activeBgCalls).toBeLessThanOrEqual(agents.length);
      }

      // Releasing the in-flight embeds must settle without looping a second pass.
      for (const resolve of embedResolvers.splice(0)) resolve();
      await waitFor(
        () =>
          activeBgCalls === 0 &&
          agents.every((id) => index.getStatus(id) === "ready"),
        "index did not settle cleanly",
      );
      expect(embedCalls).toBe(agents.length);
      expect(peakBgCalls).toBeLessThanOrEqual(agents.length * 2);
    } finally {
      await index.close();
    }
  });

  it("hands off incomplete embed failures to retryTimer instead of chaining inside startRefresh", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skill-harness-handoff-"));
    roots.push(root);
    const skill = await createSkillFixture({
      name: "retry-skill",
      description: "Retry skill",
      body: "Retry body",
    });

    let activeBgCalls = 0;
    const runInBackgroundContext = <T>(run: () => T): T => {
      activeBgCalls += 1;
      try {
        const result = run();
        if (
          result &&
          typeof (result as PromiseLike<unknown>).then === "function"
        ) {
          return Promise.resolve(result).finally(() => {
            activeBgCalls -= 1;
          }) as T;
        }
        activeBgCalls -= 1;
        return result;
      } catch (error) {
        activeBgCalls -= 1;
        throw error;
      }
    };

    const scheduledTimers: Array<{ callback: () => void; delayMs: number }> =
      [];
    let releaseFirstEmbed: (() => void) | undefined;
    let embedAttempt = 0;
    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => qmdConfig,
      runInBackgroundContext,
      nowMs: () => nowMs,
      setTimer: (callback, delayMs) => {
        const handle = { callback, delayMs };
        scheduledTimers.push(handle);
        return handle;
      },
      clearTimer: (timer) => {
        const idx = scheduledTimers.indexOf(
          timer as { callback: () => void; delayMs: number },
        );
        if (idx >= 0) scheduledTimers.splice(idx, 1);
      },
      createStore: async () =>
        createStoreDouble({
          embed: vi.fn(async () => {
            embedAttempt += 1;
            if (embedAttempt === 1) {
              await new Promise<void>((resolve) => {
                releaseFirstEmbed = resolve;
              });
              return { errors: 1 };
            }
            return { errors: 0 };
          }),
          getStatus: vi.fn(async () => ({
            needsEmbedding: embedAttempt === 1 ? 1 : 0,
            totalDocuments: 1,
          })),
        }),
    });

    try {
      scheduleSkills(index, "main", [skill]);
      await waitFor(
        () => releaseFirstEmbed !== undefined,
        "first embed did not start",
      );
      // Even when a periodic tick arrives mid-embed, failure must hand off to retryTimer.
      scheduleSkills(index, "main", [skill]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      releaseFirstEmbed!();

      await waitFor(
        () => activeBgCalls === 0 && scheduledTimers.length === 1,
        "incomplete embed did not release background call and arm retryTimer",
      );
      expect(embedAttempt).toBe(1);
      expect(scheduledTimers[0]!.delayMs).toBe(5_000);

      // Advancing time and firing retryTimer completes the second attempt.
      nowMs += 5_000;
      const retry = scheduledTimers.shift()!;
      retry.callback();
      await waitFor(
        () => embedAttempt === 2 && activeBgCalls === 0,
        "retry attempt did not finish",
      );
      expect(scheduledTimers).toHaveLength(0);
    } finally {
      await index.close();
    }
  });

  it("coalesces an in-flight body edit scheduled during refresh and rebuilds once after the active pass succeeds", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skill-harness-recheck-"));
    roots.push(root);
    const skill = await createSkillFixture({
      name: "editable-skill",
      description: "Editable skill",
      body: "Original body content",
    });

    let releaseFirstEmbed: (() => void) | undefined;
    let embedCalls = 0;
    let activeBgCalls = 0;
    let peakBgCalls = 0;
    const runInBackgroundContext = <T>(run: () => T): T => {
      activeBgCalls += 1;
      if (activeBgCalls > peakBgCalls) peakBgCalls = activeBgCalls;
      const done = () => {
        activeBgCalls -= 1;
      };
      const result = run();
      if (
        result &&
        typeof (result as PromiseLike<unknown>).then === "function"
      ) {
        return Promise.resolve(result).finally(done) as T;
      }
      done();
      return result;
    };

    const index = createSkillQmdIndex({
      dataRoot: root,
      config: () => ({
        ...qmdConfig,
        indexRefreshIntervalSeconds: 0,
      }),
      runInBackgroundContext,
      createStore: async () =>
        createStoreDouble({
          embed: vi.fn(async () => {
            embedCalls += 1;
            if (embedCalls === 1) {
              await new Promise<void>((resolve) => {
                releaseFirstEmbed = resolve;
              });
            }
            return { errors: 0 };
          }),
        }),
    });

    try {
      scheduleSkills(index, "main", [skill]);
      await waitFor(
        () => releaseFirstEmbed !== undefined,
        "first embed did not start",
      );

      // Edit SKILL.md body (same name/description/location) and re-schedule while
      // the first embed is in flight (with periodic polling disabled).
      await writeFile(
        skill.location,
        `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n\nEdited body content while refreshing\n`,
        "utf8",
      );
      scheduleSkills(index, "main", [skill]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(activeBgCalls).toBeLessThanOrEqual(1);
      scheduleSkills(index, "main", [skill]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      // Active background calls must still stay bounded (no ref stacking).
      expect(activeBgCalls).toBeLessThanOrEqual(1);

      releaseFirstEmbed!();
      await waitFor(
        () => embedCalls === 2 && activeBgCalls === 0,
        "coalesced post-success freshness recheck did not rebuild edited body",
      );

      const agentMap = JSON.parse(
        await readFile(
          path.join(root, "qmd", "skills", "agents", "main.json"),
          "utf8",
        ),
      ) as { fingerprint: string };
      const publishedBody = await readFile(
        path.join(
          root,
          "qmd",
          "skills",
          "indexes",
          agentMap.fingerprint,
          "docs",
          "body",
          "editable-skill",
          "SKILL.md",
        ),
        "utf8",
      );
      expect(publishedBody).toContain("Edited body content while refreshing");
      expect(peakBgCalls).toBeLessThanOrEqual(2);
    } finally {
      await index.close();
    }
  });
});
