import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { emitAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";
import os from "node:os";
import * as path from "node:path";
import type { OpenClawPluginApi } from "./api.js";
import { logger } from "./api.js";
import pluginEntry from "./index.js";
import { AsyncLocalStorage } from "node:async_hooks";
import * as skills from "./skills/index.js";
import * as skillRoots from "./skills/roots.js";
import * as reviewScheduling from "./review/scheduler.js";
import type { ReviewCandidate } from "./review/scheduler.js";
import {
  createWorkingSetSkillsResolver,
  createPlugin,
  extractConfiguredAgentIds,
  initializePluginDataRoot,
} from "./plugin.js";
import { getOrCreateTurnContextRegistry } from "./hooks/turn-context-registry.js";
import { FileLock } from "./file-utils.js";
import {
  readRelationSources,
  relationSourcesPath,
} from "./skills/relation-sources.js";

function parseLogReceipt(receipt: readonly unknown[] | undefined): unknown[] {
  expect(receipt).toHaveLength(1);
  const message = receipt![0] as string;
  expect(typeof message).toBe("string");
  const jsonStart = message.indexOf(" {");
  expect(jsonStart).toBeGreaterThan(0);
  return [
    message.slice(0, jsonStart),
    JSON.parse(message.slice(jsonStart + 1)),
  ];
}

// Simulate a host that has removed this retired facade.
vi.mock("openclaw/plugin-sdk/plugin-config-runtime", () => {
  throw new Error("plugin-config-runtime is no longer available");
});

vi.mock("openclaw/plugin-sdk/agent-harness-runtime", () => ({
  emitAgentEvent: vi.fn(),
}));

const { createHookHandlersSpy, createSkillIndexSpy, registerSkillToolsSpy } =
  vi.hoisted(() => ({
    createHookHandlersSpy: vi.fn(),
    createSkillIndexSpy: vi.fn(),
    registerSkillToolsSpy: vi.fn(),
  }));

// Expose configurable module exports so the retirement regression can observe
// synchronous filesystem access through named imports as well as fs.promises.
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
}));

vi.mock("./skills/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./skills/index.js")>();
  return {
    ...actual,
    registerSkillTools: (
      ...args: Parameters<typeof actual.registerSkillTools>
    ) => {
      registerSkillToolsSpy(args[1]);
      return actual.registerSkillTools(...args);
    },
  };
});

vi.mock("./hooks/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./hooks/index.js")>();
  return {
    ...actual,
    createHookHandlers: (
      ...args: Parameters<typeof actual.createHookHandlers>
    ) => {
      createHookHandlersSpy(args[0]);
      return actual.createHookHandlers(...args);
    },
  };
});

vi.mock("./qmd/skill-index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./qmd/skill-index.js")>();
  return {
    ...actual,
    createSkillQmdIndex: (
      ...args: Parameters<typeof actual.createSkillQmdIndex>
    ) => {
      createSkillIndexSpy(args[0]);
      return actual.createSkillQmdIndex(...args);
    },
  };
});

describe("createPlugin", () => {
  let stateDir: string;
  const disposers = new Set<() => void | Promise<void>>();

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-state-"));
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    vi.mocked(emitAgentEvent).mockClear();
    createHookHandlersSpy.mockReset();
    registerSkillToolsSpy.mockReset();
    createSkillIndexSpy.mockReset();
  });

  afterEach(async () => {
    try {
      const results = await Promise.allSettled(
        [...disposers].map(async (dispose) => dispose()),
      );
      disposers.clear();
      const errors = results
        .filter((result) => result.status === "rejected")
        .map((result) => result.reason);
      if (errors.length > 0)
        throw new AggregateError(errors, "Fixture disposal failed");
      if (vi.isFakeTimers()) expect(vi.getTimerCount()).toBe(0);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      vi.useRealTimers();
    }
  });

  function createApi(overrides: Partial<OpenClawPluginApi> = {}) {
    const on = vi.fn();
    const registerTool = vi.fn();
    const registerCommand = vi.fn();
    const api = {
      config: {},
      pluginConfig: {},
      runtime: {
        agent: {
          resolveAgentWorkspaceDir: () => stateDir,
        },
        config: {
          current: () => undefined,
        },
        state: {
          resolveStateDir: () => stateDir,
        },
      },
      on,
      registerTool,
      registerCommand,
      ...overrides,
      lifecycle: {
        ...overrides.lifecycle,
        onDispose(dispose: () => void | Promise<void>) {
          disposers.add(dispose);
          const unregister = overrides.lifecycle?.onDispose?.(dispose);
          return () => {
            disposers.delete(dispose);
            unregister?.();
          };
        },
      },
    } as unknown as OpenClawPluginApi & {
      on: ReturnType<typeof vi.fn>;
      registerTool: ReturnType<typeof vi.fn>;
      registerCommand: ReturnType<typeof vi.fn>;
    };
    return api;
  }

  it.each(["auto", "context-engine"])(
    "registers %s only for full instances and disposes the owning generation",
    async (turnContextMode) => {
      const registry = getOrCreateTurnContextRegistry();
      const current = () =>
        registry.list().find((c) => c.id === "skill-harness");
      const pluginConfig = { routing: { turnContextMode } };
      const first = createApi({ pluginConfig });
      createPlugin(first).register(first);
      const old = current();
      expect(old).toMatchObject({
        priority: 20,
        prepareTurnContext: expect.any(Function),
      });
      const second = createApi({ pluginConfig });
      createPlugin(second).register(second);
      const latest = current();
      expect(latest).not.toBe(old);
      const discovery = createApi({
        pluginConfig,
        registrationMode: "discovery",
      });
      createPlugin(discovery).register(discovery);
      expect(current()).toBe(latest);
      await [...disposers][0]();
      expect(current()).toBe(latest);
      await second.on.mock.calls.find(
        ([name]) => name === "gateway_stop",
      )![1]();
      expect(current()).toBeUndefined();
    },
  );

  it("synchronizes contributor registration on live configuration refresh", async () => {
    const api = createApi();
    let mode = "hook";
    vi.spyOn(api.runtime.config, "current").mockImplementation(() => ({
      plugins: {
        entries: {
          "skill-harness": { config: { routing: { turnContextMode: mode } } },
        },
      },
    }));
    createPlugin(api).register(api);
    const refresh =
      createHookHandlersSpy.mock.calls.at(-1)![0].refreshLiveConfigFromRuntime;
    const current = () =>
      getOrCreateTurnContextRegistry()
        .list()
        .find((c) => c.id === "skill-harness");
    expect(current()).toBeUndefined();
    mode = "auto";
    refresh();
    const active = current();
    expect(active?.priority).toBe(20);
    mode = "context-engine";
    refresh();
    expect(current()).toBe(active);
    mode = "hook";
    refresh();
    expect(current()).toBeUndefined();
    mode = "auto";
    refresh();
    await [...disposers][0]();
    refresh();
    expect(current()).toBeUndefined();
  });

  it("registers hooks and tools without runtime access during CLI metadata registration", () => {
    const runtime = new Proxy(Object.create(null), {
      get() {
        throw new Error("runtime unavailable");
      },
    });
    const api = createApi({
      registrationMode: "cli-metadata",
      runtime,
    } as Partial<OpenClawPluginApi>);

    expect(() => createPlugin(api).register(api)).not.toThrow();
    expect(api.on).toHaveBeenCalledTimes(8);
    expect(api.on).toHaveBeenCalledWith(
      "before_prompt_build",
      expect.any(Function),
      expect.objectContaining({ priority: -1 }),
    );
    expect(
      api.registerTool.mock.calls.map(([tool, options]) =>
        typeof tool === "function" ||
        (tool && typeof tool === "object" && "create" in tool)
          ? options?.name
          : tool.name,
      ),
    ).toEqual(["skill_list", "skill_search", "skill_view"]);
  });

  it("registers the built-entry contract and releases its discovery resources", async () => {
    const onDispose = vi.fn();
    const api = createApi({
      registrationMode: "discovery",
      lifecycle: { onDispose, registerRuntimeLifecycle: vi.fn() },
    });
    pluginEntry.register!(api);
    expect(api.on).toHaveBeenCalledTimes(8);
    expect(
      api.registerTool.mock.calls.map(([, options]) => options.name),
    ).toEqual(["skill_list", "skill_search", "skill_view"]);
    const deps = createHookHandlersSpy.mock.calls[0][0];
    const close = vi.spyOn(deps.qmdSkillIndex, "close");
    await onDispose.mock.calls[0][0]();
    expect(close).toHaveBeenCalledOnce();
  });

  it("shares Review capabilities only inside the owning plugin registration", async () => {
    const firstApi = createApi({ registrationMode: "discovery" });
    createPlugin(firstApi).register(firstApi);
    const first =
      createHookHandlersSpy.mock.calls.at(-1)![0].reviewToolRegistry;
    expect(first).toBeDefined();
    expect(registerSkillToolsSpy.mock.calls.at(-1)![0].reviewToolRegistry).toBe(
      first,
    );
    const secondApi = createApi({ registrationMode: "discovery" });
    createPlugin(secondApi).register(secondApi);
    const second =
      createHookHandlersSpy.mock.calls.at(-1)![0].reviewToolRegistry;
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    expect(registerSkillToolsSpy.mock.calls.at(-1)![0].reviewToolRegistry).toBe(
      second,
    );
  });

  it("caches a successful bundled OpenClaw root probe per instance", async () => {
    const api = createApi();

    createPlugin(api).register(api);

    const { getNativeBundledSkillsDir } =
      createHookHandlersSpy.mock.calls[0]![0];
    const probe = getNativeBundledSkillsDir();
    await expect(probe).resolves.toBe(process.env.OPENCLAW_BUNDLED_SKILLS_DIR);
    expect(getNativeBundledSkillsDir()).toBe(probe);
  });

  it("keeps native skill roots stable without a package skill root across captured generations", async () => {
    const sourceRoots: string[][] = [];
    createHookHandlersSpy.mockImplementation((deps) => {
      vi.spyOn(deps.qmdSkillIndex, "schedule").mockImplementation(
        (_agent: unknown, input: any) => {
          sourceRoots.push(input.sourceRoots);
        },
      );
    });
    const rootDir = path.join(stateDir, "extensions", "skill-harness");
    for (const generation of ["capture-a", "capture-b"]) {
      const api = createApi({
        rootDir,
        runtimeSource: path.join(stateDir, generation, "dist/index.js"),
        pluginConfig: { qmd: { indexRefreshIntervalSeconds: 0 } },
      });
      createPlugin(api).register(api);
    }
    await vi.waitFor(() => expect(sourceRoots).toHaveLength(2));
    expect(sourceRoots[0]).not.toContain(path.join(rootDir, "skills"));
    expect(sourceRoots[0]).toContain(process.env.OPENCLAW_BUNDLED_SKILLS_DIR);
    expect(sourceRoots[1]).toEqual(sourceRoots[0]);
    createHookHandlersSpy.mockReset();
  });

  it("stops polling and closes indexes when the generation is disposed", async () => {
    vi.useFakeTimers();
    const onDispose = vi.fn();
    const api = createApi({
      lifecycle: { onDispose, registerRuntimeLifecycle: vi.fn() },
    });
    createPlugin(api).register(api);
    const deps = createHookHandlersSpy.mock.calls[0][0];
    const closeSkills = vi.spyOn(deps.qmdSkillIndex, "close");
    expect(onDispose).toHaveBeenCalledOnce();
    await onDispose.mock.calls[0][0]();
    expect(closeSkills).toHaveBeenCalledOnce();
  });

  it("publishes complete scheduled catalogs and preserves the mapping after scanner EIO", async () => {
    const skillRoot = path.join(stateDir, "skills");
    const skillDir = path.join(skillRoot, "fixture");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: fixture\ndescription: Fixture\n---\nBody.",
    );
    vi.spyOn(os, "homedir").mockReturnValue(path.join(stateDir, "home"));
    vi.spyOn(skillRoots, "resolveOpenClawBundledSkillsDir").mockResolvedValue(
      undefined,
    );
    createSkillIndexSpy.mockImplementation((params) => {
      params.createStore = async () => ({
        update: async () => ({}),
        embed: async () => ({ errors: 0 }),
        getStatus: async () => ({ needsEmbedding: 0 }),
        close: async () => {},
      });
    });
    const api = createApi({
      pluginConfig: {
        qmd: {
          indexRefreshIntervalSeconds: 0,
          embedding: {
            baseUrl: "https://fixture.invalid",
            model: "fixture-embedding",
            apiKey: "fixture",
          },
          expansion: {
            baseUrl: "https://fixture.invalid",
            model: "fixture-expansion",
            apiKey: "fixture",
          },
        },
      },
    });
    createPlugin(api).register(api);
    const { qmdSkillIndex, scheduleSkillSearchIndex } =
      registerSkillToolsSpy.mock.calls[0][0];
    const mappingPath = path.join(
      stateDir,
      "plugins",
      "skill-harness",
      "qmd",
      "skills",
      "agents",
      "main.json",
    );
    await vi.waitFor(() =>
      expect(qmdSkillIndex.getStatus("main")).toBe("ready"),
    );
    const mapping = fs.readFileSync(mappingPath, "utf8");
    expect(JSON.parse(mapping).allowedSkillNames).toEqual(["fixture"]);

    skills.clearSkillIndexCache();
    const readDirectory = fs.promises.readdir;
    let scanAttempts = 0;
    vi.spyOn(fs.promises, "readdir").mockImplementation((...args) => {
      if (args[0] === skillRoot && ++scanAttempts === 1) {
        return Promise.reject(
          Object.assign(new Error("temporary I/O failure"), { code: "EIO" }),
        );
      }
      return Reflect.apply(readDirectory, fs.promises, args);
    });
    const schedule = vi.spyOn(qmdSkillIndex, "schedule");
    await scheduleSkillSearchIndex("main");
    expect(scanAttempts).toBe(1);
    expect(schedule).not.toHaveBeenCalled();
    expect(fs.readFileSync(mappingPath, "utf8")).toBe(mapping);

    await scheduleSkillSearchIndex("main");
    expect(scanAttempts).toBe(2);
    expect(schedule).toHaveBeenCalledOnce();
    expect(schedule).toHaveBeenCalledWith(
      "main",
      expect.objectContaining({
        skills: [expect.objectContaining({ name: "fixture" })],
      }),
    );
  });

  it("preserves a published catalog on bundled-root probe EIO and recovers search on the next successful probe", async () => {
    const gatewayRoot = path.join(stateDir, "openclaw");
    const entry = path.join(gatewayRoot, "openclaw.mjs");
    const bundledRoot = path.join(gatewayRoot, "skills");
    const workspaceRoot = path.join(stateDir, "skills");
    function writeSkill(root: string, name: string) {
      const directory = path.join(root, name);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(
        path.join(directory, "SKILL.md"),
        `---\nname: ${name}\ndescription: Fixture\n---\nBody.`,
      );
    }
    writeSkill(bundledRoot, "bundled-fixture");
    writeSkill(workspaceRoot, "workspace-fixture");
    fs.writeFileSync(
      path.join(gatewayRoot, "package.json"),
      '{"name":"openclaw"}',
    );
    fs.writeFileSync(entry, "");
    vi.stubEnv("OPENCLAW_BUNDLED_SKILLS_DIR", undefined);
    vi.spyOn(os, "homedir").mockReturnValue(path.join(stateDir, "home"));

    const storeSearch = vi.fn(async () => []);
    createSkillIndexSpy.mockImplementation((params) => {
      params.createStore = async () => ({
        update: async () => ({}),
        embed: async () => ({ errors: 0 }),
        getStatus: async () => ({ needsEmbedding: 0 }),
        search: storeSearch,
        close: async () => {},
      });
    });
    const pluginConfig = {
      qmd: {
        indexRefreshIntervalSeconds: 0,
        embedding: {
          baseUrl: "https://fixture.invalid",
          model: "fixture-embedding",
          apiKey: "fixture",
        },
        expansion: {
          baseUrl: "https://fixture.invalid",
          model: "fixture-expansion",
          apiKey: "fixture",
        },
      },
    };
    const mappingPath = path.join(
      stateDir,
      "plugins",
      "skill-harness",
      "qmd",
      "skills",
      "agents",
      "main.json",
    );

    const originalArgv = process.argv;
    process.argv = [originalArgv[0]!, entry, ...originalArgv.slice(2)];
    try {
      const healthy = createApi({ pluginConfig });
      createPlugin(healthy).register(healthy);
      const healthyIndex =
        registerSkillToolsSpy.mock.calls.at(-1)![0].qmdSkillIndex;
      await vi.waitFor(() =>
        expect(healthyIndex.getStatus("main")).toBe("ready"),
      );
      const mapping = fs.readFileSync(mappingPath, "utf8");
      expect(JSON.parse(mapping).allowedSkillNames).toEqual([
        "bundled-fixture",
        "workspace-fixture",
      ]);
      await [...disposers][0]!();

      const readDirectory = fs.promises.readdir;
      let failProbe = true;
      let failedProbes = 0;
      vi.spyOn(fs.promises, "readdir").mockImplementation((...args) => {
        if (args[0] === bundledRoot && failProbe) {
          failedProbes++;
          return Promise.reject(
            Object.assign(new Error("temporary I/O failure"), { code: "EIO" }),
          );
        }
        return Reflect.apply(readDirectory, fs.promises, args);
      });
      const api = createApi({ pluginConfig });
      createPlugin(api).register(api);
      const { qmdSkillIndex, scheduleSkillSearchIndex } =
        registerSkillToolsSpy.mock.calls.at(-1)![0];
      const schedule = vi.spyOn(qmdSkillIndex, "schedule");
      const qmdSearch = vi.spyOn(qmdSkillIndex, "search");
      await scheduleSkillSearchIndex("main");
      expect(failedProbes).toBeGreaterThan(0);
      expect(schedule).not.toHaveBeenCalled();
      expect(fs.readFileSync(mappingPath, "utf8")).toBe(mapping);

      const [searchFactory] = api.registerTool.mock.calls.find(
        ([, options]) => options.name === "skill_search",
      )!;
      const searchTool = searchFactory.create({ agentId: "main" });
      const probeCount = failedProbes;
      const degraded = await searchTool.execute("search", {
        query: "workspace-fixture",
        show_related: false,
      });
      expect(degraded.details).toMatchObject({
        success: true,
        degraded: "index-unavailable",
        skills: [expect.objectContaining({ name: "workspace-fixture" })],
      });
      expect(failedProbes).toBe(probeCount + 1);
      expect(qmdSearch).not.toHaveBeenCalled();
      expect(fs.readFileSync(mappingPath, "utf8")).toBe(mapping);

      failProbe = false;
      writeSkill(bundledRoot, "new-bundled-fixture");
      await scheduleSkillSearchIndex("main");
      await vi.waitFor(() => {
        expect(
          JSON.parse(fs.readFileSync(mappingPath, "utf8")).allowedSkillNames,
        ).toEqual([
          "bundled-fixture",
          "new-bundled-fixture",
          "workspace-fixture",
        ]);
        expect(qmdSkillIndex.getStatus("main")).toBe("ready");
      });
      const recovered = await searchTool.execute("search", {
        query: "new-bundled-fixture",
        show_related: false,
      });
      expect(recovered.details).toMatchObject({
        success: true,
        skills: expect.arrayContaining([
          expect.objectContaining({
            name: "new-bundled-fixture",
            source: "bundled",
          }),
        ]),
      });
      expect(recovered.details).not.toHaveProperty("degraded");
      expect(storeSearch).toHaveBeenCalled();
    } finally {
      process.argv = originalArgv;
    }
  });

  it("disposes failed QMD workers and their retries through fixture teardown", async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(skillRoots, "resolveOpenClawBundledSkillsDir").mockResolvedValue(
      undefined,
    );
    vi.spyOn(skills, "scanAvailableSkills").mockResolvedValue({
      skills: [],
      complete: true,
    });
    const rejectStore = vi.fn(async () => {
      throw new Error("fixture index failure");
    });
    createSkillIndexSpy.mockImplementation((params) => {
      params.createStore = rejectStore;
    });
    const api = createApi({
      pluginConfig: {
        qmd: {
          embedding: {
            baseUrl: "https://fixture.invalid",
            apiKey: "fixture",
            model: "fixture-embedding",
          },
          expansion: {
            baseUrl: "https://fixture.invalid",
            apiKey: "fixture",
            model: "fixture-expansion",
          },
        },
      },
    });
    createPlugin(api).register(api);
    const { qmdSkillIndex } = createHookHandlersSpy.mock.calls[0][0];
    await vi.waitFor(() => {
      expect(qmdSkillIndex.getStatus("main")).toBe("failed");
    });
    expect(rejectStore).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    // Deliberately leave the failed worker to the fixture's afterEach cleanup.
    onTestFinished(() => {
      expect(qmdSkillIndex.getStatus("main")).toBe("idle");
    });
  });

  it("leaves no retry timers when QMD workers fail after shutdown starts", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(skillRoots, "resolveOpenClawBundledSkillsDir").mockResolvedValue(
      undefined,
    );
    vi.spyOn(skills, "scanAvailableSkills").mockResolvedValue({
      skills: [],
      complete: true,
    });
    let rejectBuild!: (error: Error) => void;
    const build = new Promise<never>((_resolve, reject) => {
      rejectBuild = reject;
    });
    const embed = vi.fn(() => build);
    const createStore = vi.fn(async () => ({
      update: vi.fn(async () => {}),
      embed,
      getStatus: vi.fn(async () => ({ needsEmbedding: 0 })),
      close: vi.fn(async () => {}),
    }));
    createSkillIndexSpy.mockImplementation((params) => {
      params.createStore = createStore;
    });
    const api = createApi({
      pluginConfig: {
        qmd: {
          embedding: {
            baseUrl: "https://fixture.invalid",
            apiKey: "fixture",
            model: "fixture-embedding",
          },
          expansion: {
            baseUrl: "https://fixture.invalid",
            apiKey: "fixture",
            model: "fixture-expansion",
          },
        },
      },
    });
    createPlugin(api).register(api);
    const { qmdSkillIndex } = createHookHandlersSpy.mock.calls[0][0];
    const closeSkills = vi.spyOn(qmdSkillIndex, "close");
    try {
      await vi.waitFor(() => expect(embed).toHaveBeenCalledOnce());
      const stop = api.on.mock.calls.find(
        ([name]) => name === "gateway_stop",
      )![1] as () => Promise<void>;
      let stopped = false;
      const stopping = stop().then(() => {
        stopped = true;
      });
      await vi.waitFor(() => {
        expect(closeSkills).toHaveBeenCalledOnce();
      });
      expect(stopped).toBe(false);
      rejectBuild(new Error("fixture build failed during shutdown"));
      await stopping;
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(createStore).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      rejectBuild(new Error("fixture cleanup"));
    }
  });

  it.each(["gateway_stop", "onDispose"] as const)(
    "stops QMD retries at %s while draining pending discovery in the current instance context",
    async (entrypoint) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const context = new AsyncLocalStorage<{
        request?: string;
        registry: string;
      }>();
      let registry = "initial";
      let blockDiscovery = false;
      let release!: () => void;
      const blocked = new Promise<{ skills: never[]; complete: boolean }>(
        (resolve) => {
          release = () => resolve({ skills: [], complete: true });
        },
      );
      const observations: unknown[] = [];
      const list = vi
        .spyOn(skills, "scanAvailableSkills")
        .mockImplementation(async () => {
          observations.push(context.getStore());
          return blockDiscovery ? blocked : { skills: [], complete: true };
        });
      vi.spyOn(skillRoots, "resolveOpenClawBundledSkillsDir").mockResolvedValue(
        undefined,
      );
      const closeRetiredStore = vi
        .fn()
        .mockResolvedValue(undefined)
        .mockRejectedValueOnce(new Error("fixture retirement failure"));
      const createStore = vi
        .fn()
        .mockRejectedValue(new Error("fixture refresh failure"))
        .mockResolvedValueOnce({
          update: async () => ({}),
          embed: async () => ({ errors: 0 }),
          getStatus: async () => ({ needsEmbedding: 0 }),
          close: closeRetiredStore,
        });
      createSkillIndexSpy.mockImplementation((params) => {
        params.createStore = createStore;
        params.nowMs = () => 1_000;
      });
      const timers = vi.spyOn(globalThis, "setTimeout");
      const onDispose = vi.fn();
      const admitted: unknown[] = [];
      const api = createApi({
        pluginConfig: {
          qmd: {
            indexRefreshIntervalSeconds: 300,
            embedding: {
              baseUrl: "https://fixture.invalid",
              model: "fixture-embedding",
              apiKey: "fixture",
            },
            expansion: {
              baseUrl: "https://fixture.invalid",
              model: "fixture-expansion",
              apiKey: "fixture",
            },
          },
        },
        lifecycle: {
          registerRuntimeLifecycle: vi.fn(),
          onDispose,
          runInBackgroundContext: (run) => {
            const result = context.run({ registry }, run);
            admitted.push(result);
            return result;
          },
        },
      });
      context.run({ request: "registration", registry: "request" }, () =>
        createPlugin(api).register(api),
      );
      const deps = createHookHandlersSpy.mock.calls[0][0];
      const close = vi.spyOn(deps.qmdSkillIndex, "close");
      const schedule = vi.spyOn(deps.qmdSkillIndex, "schedule");
      await vi.waitFor(() => {
        expect(deps.qmdSkillIndex.getStatus("main")).toBe("ready");
      });
      expect(list).toHaveBeenCalledOnce();
      expect(observations).toEqual([{ registry: "initial" }]);
      expect(
        admitted.some(
          (result) =>
            typeof result === "object" && result !== null && "unref" in result,
        ),
      ).toBe(true);

      const root = path.join(stateDir, "skills");
      const location = path.join(root, "fixture", "SKILL.md");
      fs.mkdirSync(path.dirname(location), { recursive: true });
      fs.writeFileSync(
        location,
        "---\nname: fixture\ndescription: Fixture\n---\nBody.",
      );
      deps.qmdSkillIndex.schedule("main", {
        skills: [{ name: "fixture", description: "Fixture", location }],
        sourceRoots: [root],
      });
      await vi.waitFor(() => {
        expect(deps.qmdSkillIndex.getStatus("main")).toBe("failed");
        expect(closeRetiredStore).toHaveBeenCalledOnce();
        expect(
          timers.mock.calls.filter(([, delay]) => delay === 5_000),
        ).toHaveLength(2);
      });
      expect(createStore).toHaveBeenCalledTimes(2);
      schedule.mockClear();
      registry = "replacement";
      const parameters = createSkillIndexSpy.mock.calls[0]![0];
      expect(
        context.run({ request: "expired", registry: "request" }, () =>
          parameters.runInBackgroundContext(() => context.getStore()),
        ),
      ).toEqual({ registry: "replacement" });
      blockDiscovery = true;
      const timerCallIndex = timers.mock.calls.findIndex(
        ([, delay]) => delay === 300_000,
      );
      const callback = timers.mock.calls[
        timerCallIndex
      ]![0] as () => Promise<void>;
      clearTimeout(timers.mock.results[timerCallIndex]!.value);
      const refresh = context.run(
        { request: "expired", registry: "request" },
        callback,
      );
      try {
        await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
        expect(observations.at(-1)).toEqual({ registry: "replacement" });
        expect(vi.getTimerCount()).toBe(2);
        const stop =
          entrypoint === "onDispose"
            ? onDispose.mock.calls[0]![0]
            : api.on.mock.calls.find(([name]) => name === "gateway_stop")![1];
        let stopped = false;
        const admissionCount = admitted.length;
        const stopping = stop().then(() => {
          stopped = true;
        });
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(stopped).toBe(false);
        expect(close).not.toHaveBeenCalled();
        expect(createStore).toHaveBeenCalledTimes(2);
        expect(closeRetiredStore).toHaveBeenCalledOnce();
        expect(admitted).toHaveLength(admissionCount);
        expect(schedule).not.toHaveBeenCalled();
        release();
        await Promise.all([refresh, stopping]);
        expect(closeRetiredStore).toHaveBeenCalledTimes(2);
        expect(schedule).not.toHaveBeenCalled();
        expect(close).toHaveBeenCalledOnce();
        await onDispose.mock.calls[0]![0]();
        expect(close).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        release();
        await refresh;
      }
    },
  );

  it("continues recurring maintenance after a refresh fails", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(skillRoots, "resolveOpenClawBundledSkillsDir").mockResolvedValue(
      undefined,
    );
    vi.spyOn(skills, "scanAvailableSkills").mockResolvedValue({
      skills: [],
      complete: true,
    });
    const maintenance = vi.fn().mockRejectedValue(new Error("refresh failed"));
    createHookHandlersSpy.mockImplementation((deps) => {
      deps.qmdSkillIndex.maintenance = maintenance;
      vi.spyOn(deps.qmdSkillIndex, "schedule").mockImplementation(() => {});
    });
    const onDispose = vi.fn();
    const api = createApi({
      pluginConfig: { qmd: { indexRefreshIntervalSeconds: 300 } },
      lifecycle: { onDispose, registerRuntimeLifecycle: vi.fn() },
    });
    createPlugin(api).register(api);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(maintenance).toHaveBeenCalledTimes(3);
    await onDispose.mock.calls[0][0]();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops pending background resources when its public lifecycle signal aborts", async () => {
    vi.useFakeTimers();
    const lifecycle = new AbortController();
    const onDispose = vi.fn();
    const api = createApi({
      lifecycle: {
        signal: lifecycle.signal,
        onDispose,
        registerRuntimeLifecycle: vi.fn(),
      },
    });
    createPlugin(api).register(api);
    const deps = createHookHandlersSpy.mock.calls[0][0];
    const close = vi.spyOn(deps.qmdSkillIndex, "close");
    lifecycle.abort();
    expect(deps.reviewScheduler.isDisposed()).toBe(true);
    await onDispose.mock.calls[0][0]();
    expect(close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["cli-metadata", "discovery", "tool-discovery"] as const)(
    "does not start background indexing during %s registration",
    (registrationMode) => {
      const api = createApi({ registrationMode });
      createPlugin(api).register(api);
      expect(createHookHandlersSpy).toHaveBeenCalled();
    },
  );

  it("registers the session_end hook", () => {
    const api = createApi();

    createPlugin(api).register(api);

    expect(api.on).toHaveBeenCalledWith("session_end", expect.any(Function));
  });

  it.each(["discovery", "tool-discovery"] as const)(
    "registers hooks cleanly during %s",
    async (registrationMode) => {
      const api = createApi({ registrationMode });
      createPlugin(api).register(api);
      const deps = createHookHandlersSpy.mock.calls[0][0];
      await deps.qmdSkillIndex.close();
    },
  );

  it("registers tool tracking and finalize hooks", () => {
    const api = createApi();

    createPlugin(api).register(api);

    expect(api.on).toHaveBeenCalledWith(
      "before_tool_call",
      expect.any(Function),
    );
    expect(api.on).toHaveBeenCalledWith(
      "tool_result_persist",
      expect.any(Function),
    );
    expect(api.on).toHaveBeenCalledWith(
      "before_agent_finalize",
      expect.any(Function),
    );
    expect(api.on).not.toHaveBeenCalledWith(
      "message_sending",
      expect.any(Function),
    );
    expect(api.on).toHaveBeenCalledWith("agent_end", expect.any(Function));
  });

  it("defers Review for multiple active admissions and pending session-ID fences", () => {
    const createScheduler = vi.spyOn(
      reviewScheduling,
      "createIntentReviewScheduler",
    );
    const api = createApi();
    createPlugin(api).register(api);
    const { turnAssociations } = createHookHandlersSpy.mock.calls[0][0];
    const isSystemActive = createScheduler.mock.calls[0][0]!.isSystemActive!;
    const sessionId = "busy-session";
    const sessionKey = "agent:main:main";
    const sparse = { ctx: {}, snapshot: { sessionId } } as ReviewCandidate;
    const canonical = { ...sparse, sessionKey };
    const turns = ["older-replay", "current"].map((turnKey) => ({
      turnKey,
      sessionId,
      sessionKey,
    }));
    for (const turn of turns) {
      const owner = {};
      turnAssociations.claimNativeRun(turn.turnKey, owner, sessionId);
      expect(isSystemActive(sparse)).toBe(true);
      expect(isSystemActive(canonical)).toBe(true);
      turnAssociations.bindNativeRun(turn.turnKey, owner, turn);
    }
    expect(turnAssociations.resolveSession(sessionKey)).toBeUndefined();
    expect(isSystemActive(canonical)).toBe(true);
    expect(isSystemActive(sparse)).toBe(true);
    turnAssociations.markAssociationTerminal(turns[0]);
    expect(isSystemActive(sparse)).toBe(true);
    turnAssociations.markAssociationTerminal(turns[1]);
    expect(isSystemActive(sparse)).toBe(false);
    expect(isSystemActive(canonical)).toBe(false);
  });

  it("shares prompt turn activity with Review until settled lifecycle, including tools after an outbound preamble", async () => {
    const createScheduler = vi.spyOn(
      reviewScheduling,
      "createIntentReviewScheduler",
    );
    const registerAgentEventSubscription = vi.fn();
    const api = createApi({
      agent: {
        events: { registerAgentEventSubscription },
      } as OpenClawPluginApi["agent"],
      pluginConfig: { routing: { skills: { search: { limit: 0 } } } },
    });
    createPlugin(api).register(api);
    expect(registerAgentEventSubscription).toHaveBeenCalledExactlyOnceWith({
      id: "skill-harness:lifecycle",
      streams: ["lifecycle"],
      phases: ["end", "error"],
      handle: expect.any(Function),
    });
    const isSystemActive = createScheduler.mock.calls[0][0]?.isSystemActive;
    expect(isSystemActive).toBeTypeOf("function");
    const deps = createHookHandlersSpy.mock.calls[0][0];
    const hook = (name: string) =>
      api.on.mock.calls.find(([event]) => event === name)?.[1];
    const ctx = {
      agentId: "main",
      runId: "preamble-run",
      sessionId: "preamble-session",
      sessionKey: "agent:main:main",
      messageProvider: "webchat",
      trigger: "user",
    };
    const candidate = {
      sessionKey: "",
      ctx: { sessionKey: " " },
      snapshot: { sessionId: ctx.sessionId, sessionKey: ctx.sessionKey },
    } as ReviewCandidate;
    expect(isSystemActive!(candidate)).toBe(false);
    await hook("before_prompt_build")(
      { prompt: "Check my tools", messages: [] },
      ctx,
    );
    expect(isSystemActive!(candidate)).toBe(true);
    await hook("message_sending")?.({ content: "Checking the inputs." }, ctx);
    expect(
      deps.tracker.getCurrentState(ctx.sessionId)?.timestamps?.end,
    ).toBeUndefined();
    await hook("after_tool_call")(
      {
        toolName: "skill_view",
        params: { name: "fixture" },
        result: JSON.stringify({
          success: true,
          name: "fixture",
          path: "/skills/fixture/SKILL.md",
          content: "Instructions",
        }),
      },
      ctx,
    );
    expect(deps.tracker.getCurrentState(ctx.sessionId)?.skillsUsed).toEqual([
      { name: "fixture", path: "/skills/fixture/SKILL.md" },
    ]);
    expect(isSystemActive!(candidate)).toBe(true);
    await hook("agent_end")(
      { messages: [{ role: "assistant", content: "Done." }], success: true },
      ctx,
    );
    expect(isSystemActive!(candidate)).toBe(true);
    await registerAgentEventSubscription.mock.calls[0][0].handle({
      ...ctx,
      stream: "lifecycle",
      seq: 1,
      ts: Date.now(),
      data: { phase: "end", executionSettled: true },
    });
    expect(
      deps.tracker.getCurrentState(ctx.sessionId)?.timestamps?.end,
    ).toBeTruthy();
    expect(isSystemActive!(candidate)).toBe(false);
  });

  it("registers skill tools without legacy review command surfaces", () => {
    const api = createApi();

    createPlugin(api).register(api);

    expect(
      api.registerTool.mock.calls.map(([tool, options]) =>
        typeof tool === "function" ||
        (tool && typeof tool === "object" && "create" in tool)
          ? options?.name
          : tool.name,
      ),
    ).toEqual(["skill_list", "skill_search", "skill_view"]);
    expect(api.registerCommand).not.toHaveBeenCalled();
  });

  it("registers before_prompt_build with lower priority to run after default prompt-build hooks", () => {
    const api = createApi();

    createPlugin(api).register(api);

    expect(api.on).toHaveBeenCalledWith(
      "before_prompt_build",
      expect.any(Function),
      {
        timeoutMs: 151_500,
        priority: -1,
      },
    );
  });

  it("publishes the configured Decision length skip from the registered prompt hook", async () => {
    const api = createApi({
      pluginConfig: { routing: { decision: { enabled: true, minChars: 6 } } },
    });
    createPlugin(api).register(api);
    const promptHook = api.on.mock.calls.find(
      ([name]) => name === "before_prompt_build",
    )?.[1];
    expect(promptHook).toBeTypeOf("function");

    await promptHook(
      { prompt: "check", messages: [] },
      {
        agentId: "main",
        runId: "short-request",
        sessionId: "prompt-session",
        sessionKey: "agent:main:main",
        messageProvider: "webchat",
        trigger: "user",
      },
    );

    expect(emitAgentEvent).toHaveBeenCalledExactlyOnceWith({
      runId: "short-request",
      sessionKey: "agent:main:main",
      stream: "plugin:skill-harness",
      data: {
        kind: "skill-harness.pipeline",
        phase: "pipeline",
        state: "skipped",
        sessionKey: "agent:main:main",
        reason: "below_min_chars",
        decisionReason: "below_min_chars",
        durationMs: 0,
      },
    });
  });

  it("initializes the runtime data root under the OpenClaw state directory", () => {
    const api = createApi();

    createPlugin(api).register(api);

    const dataRoot = path.join(stateDir, "plugins", "skill-harness");
    expect(fs.existsSync(path.join(dataRoot, "sessions"))).toBe(true);
    expect(fs.existsSync(path.join(dataRoot, "experiences"))).toBe(false);
    expect(fs.existsSync(path.join(dataRoot, "sessions", "stats.json"))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(dataRoot, "sessions", "review.json"))).toBe(
      false,
    );
  });

  it("keeps runtime stats and review files at the data-root level", () => {
    const api = createApi();
    const dataRoot = path.join(stateDir, "plugins", "skill-harness");
    fs.mkdirSync(dataRoot, { recursive: true });
    fs.writeFileSync(path.join(dataRoot, "stats.json"), '{"stats":true}');
    fs.writeFileSync(
      path.join(dataRoot, "review.json"),
      '{"schemaVersion":6,"createdAt":"2026-07-01T00:00:00.000Z","updatedAt":"2026-07-01T00:00:00.000Z","processedEvents":{},"reviewedSkillEpochs":{},"historicalKeywordAudits":{}}',
    );

    createPlugin(api).register(api);

    expect(fs.readFileSync(path.join(dataRoot, "stats.json"), "utf-8")).toBe(
      '{"stats":true}',
    );
    expect(fs.existsSync(path.join(dataRoot, "sessions", "stats.json"))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(dataRoot, "sessions", "review.json"))).toBe(
      false,
    );
  });

  it("ignores legacy evolution.json without creating review.json", () => {
    const dataRoot = path.join(stateDir, "plugins", "skill-harness");
    fs.mkdirSync(dataRoot, { recursive: true });
    const legacyLog = '{"schemaVersion":4}';
    fs.writeFileSync(path.join(dataRoot, "evolution.json"), legacyLog);

    initializePluginDataRoot({ dataRoot });

    expect(
      fs.readFileSync(path.join(dataRoot, "evolution.json"), "utf-8"),
    ).toBe(legacyLog);
    expect(fs.existsSync(path.join(dataRoot, "review.json"))).toBe(false);
  });

  it.each(["gateway_stop", "dispose"])(
    "%s cancels selector admission and drains it before closing indexes",
    async (stopKind) => {
      fs.mkdirSync(path.join(stateDir, "skills", "fixture"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(stateDir, "skills", "fixture", "SKILL.md"),
        "---\nname: fixture\ndescription: Fixture.\n---\nInstructions.",
      );
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const selector = vi.fn(async (_params: { signal?: AbortSignal }) => {
        await gate;
        return {
          skills: ["fixture"],
          confidence: 0.9,
          reason: "fixture",
        };
      });
      const closeSkills = vi.fn(async () => {});
      createHookHandlersSpy.mockImplementation((deps) => {
        deps.routingSelector = selector;
        vi.spyOn(deps.qmdSkillIndex, "schedule").mockImplementation(() => {});
        vi.spyOn(deps.qmdSkillIndex, "search").mockResolvedValue([]);
        vi.spyOn(deps.qmdSkillIndex, "close").mockImplementation(closeSkills);
        deps.qmdSkillIndex.maintenance = vi.fn().mockResolvedValue(undefined);
      });
      const onDispose = vi.fn();
      const api = createApi({
        pluginConfig: {
          qmd: { indexRefreshIntervalSeconds: 0 },
        },
        lifecycle: { onDispose, registerRuntimeLifecycle: vi.fn() },
      });
      createPlugin(api).register(api);
      const prompt = api.on.mock.calls.find(
        ([name]) => name === "before_prompt_build",
      )?.[1];
      const stop =
        stopKind === "dispose"
          ? onDispose.mock.calls[0][0]
          : api.on.mock.calls.find(([name]) => name === "gateway_stop")?.[1];
      const ctx = {
        agentId: "main",
        sessionId: "prompt-stop",
        sessionKey: "agent:main:main",
        runId: "turn",
        trigger: "user",
        messageProvider: "webchat",
      };
      const event = {
        prompt: "fixture",
        messages: [{ role: "user", content: "fixture" }],
      };
      try {
        const pending = prompt(event, ctx);
        await vi.waitFor(() => expect(selector).toHaveBeenCalledTimes(1));
        const params = selector.mock.calls[0][0] as { signal?: AbortSignal };
        const stopping = stop();
        expect(params.signal?.aborted).toBe(true);
        await Promise.resolve();
        expect(closeSkills).not.toHaveBeenCalled();
        expect((await pending)?.prependContext).toBeUndefined();
        expect(
          (await prompt(event, { ...ctx, runId: "next" }))?.prependContext,
        ).toBeUndefined();
        expect(selector).toHaveBeenCalledTimes(1);
        release();
        await stopping;
        expect(closeSkills).toHaveBeenCalledTimes(1);
      } finally {
        release();
      }
    },
  );

  it.each(["full", "discovery", "tool-discovery", "cli-metadata"] as const)(
    "leaves retired data untouched during %s registration, refresh and disposal",
    async (registrationMode) => {
      vi.useFakeTimers();
      const dataRoot = path.join(stateDir, "plugins", "skill-harness");
      const retiredRoots = [
        path.join(dataRoot, "experiences"),
        path.join(dataRoot, "qmd", "experiences"),
      ];
      for (const root of retiredRoots) {
        fs.mkdirSync(root, { recursive: true });
        fs.writeFileSync(path.join(root, "sentinel"), "preserved");
      }
      const syncMethods = [
        "existsSync",
        "lstatSync",
        "statSync",
        "realpathSync",
        "readdirSync",
        "mkdirSync",
        "readFileSync",
        "writeFileSync",
        "rmSync",
        "renameSync",
      ] as const;
      const asyncMethods = [
        "access",
        "lstat",
        "stat",
        "realpath",
        "readdir",
        "mkdir",
        "open",
        "readFile",
        "writeFile",
        "rm",
        "rename",
      ] as const;
      const probes = [
        ...syncMethods.map((method) => vi.spyOn(fs, method)),
        ...asyncMethods.map((method) => vi.spyOn(fs.promises, method)),
      ];
      let maintenance: ReturnType<typeof vi.spyOn>;
      createHookHandlersSpy.mockImplementation((deps) => {
        maintenance = vi.spyOn(deps.qmdSkillIndex, "maintenance");
        vi.spyOn(deps.qmdSkillIndex, "schedule").mockImplementation(() => {});
      });
      const onDispose = vi.fn();
      const api = createApi({
        registrationMode,
        pluginConfig: { qmd: { indexRefreshIntervalSeconds: 300 } },
        lifecycle: { onDispose, registerRuntimeLifecycle: vi.fn() },
      });
      createPlugin(api).register(api);
      expect(createSkillIndexSpy.mock.calls[0][0].readOnly).toBe(
        registrationMode !== "full",
      );
      expect(
        api.registerTool.mock.calls.map(([, options]) => options.name),
      ).toEqual(["skill_list", "skill_search", "skill_view"]);
      expect(maintenance).toHaveBeenCalledTimes(
        registrationMode === "full" ? 1 : 0,
      );
      await vi.advanceTimersByTimeAsync(299_999);
      expect(maintenance).toHaveBeenCalledTimes(
        registrationMode === "full" ? 1 : 0,
      );
      await vi.advanceTimersByTimeAsync(1);
      expect(maintenance).toHaveBeenCalledTimes(
        registrationMode === "full" ? 2 : 0,
      );
      await onDispose.mock.calls[0][0]();

      expect(fs.mkdirSync).toHaveBeenCalledWith(
        path.join(dataRoot, "sessions"),
        { recursive: true },
      );
      for (const probe of probes) {
        const accesses = probe.mock.calls
          .flat()
          .filter(
            (arg) =>
              typeof arg === "string" &&
              retiredRoots.some(
                (root) => arg === root || arg.startsWith(root + path.sep),
              ),
          );
        expect(accesses).toEqual([]);
      }
      for (const root of retiredRoots) {
        expect(fs.readFileSync(path.join(root, "sentinel"), "utf8")).toBe(
          "preserved",
        );
      }
    },
  );

  it("uses current authoritative agents for maintenance and stops refreshing removed agents", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // Registry scheduling is the contract here, not filesystem discovery latency.
    vi.spyOn(skillRoots, "resolveOpenClawBundledSkillsDir").mockResolvedValue(
      undefined,
    );
    vi.spyOn(skills, "scanAvailableSkills").mockResolvedValue({
      skills: [],
      complete: true,
    });
    let current: unknown = {
      agents: { entries: { coder: {} } },
      plugins: {
        entries: {
          "skill-harness": {
            config: {
              qmd: { indexRefreshIntervalSeconds: 300 },
              skills: { workingSet: { agents: { writer: [] } } },
            },
          },
        },
      },
    };
    const schedule = vi.fn();
    createHookHandlersSpy.mockImplementation((deps) => {
      vi.spyOn(deps.qmdSkillIndex, "schedule").mockImplementation(schedule);
      deps.qmdSkillIndex.maintenance = vi.fn().mockResolvedValue(undefined);
    });
    const onDispose = vi.fn();
    const api = createApi({
      config: { agents: { entries: { stale: {} } } },
      pluginConfig: {
        qmd: { indexRefreshIntervalSeconds: 300 },
        skills: { workingSet: { agents: { writer: [] } } },
      },
      lifecycle: { onDispose, registerRuntimeLifecycle: vi.fn() },
    });
    api.runtime.config.current = (() =>
      current) as typeof api.runtime.config.current;
    createPlugin(api).register(api);
    const { activeAgentIds } = createSkillIndexSpy.mock.calls[0][0];
    expect(activeAgentIds()).toEqual(["main", "coder", "writer"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(schedule).toHaveBeenCalledTimes(3);
    expect(schedule.mock.calls.map(([id]) => id).sort()).toEqual([
      "coder",
      "main",
      "writer",
    ]);
    schedule.mockClear();
    current = { agents: { entries: {} } };
    await vi.advanceTimersByTimeAsync(300_000);
    expect(schedule).toHaveBeenCalledExactlyOnceWith(
      "main",
      expect.any(Object),
    );
    expect(activeAgentIds()).toEqual(["main"]);
    current = { agents: { entries: [] } };
    expect(activeAgentIds()).toBeUndefined();
    current = undefined;
    expect(activeAgentIds()).toBeUndefined();
    api.runtime.config.current = () => {
      throw new Error("unavailable");
    };
    expect(activeAgentIds()).toBeUndefined();
    await onDispose.mock.calls[0][0]();
  });

  it("extracts configured agent IDs from entries", () => {
    const config = {
      agents: {
        defaults: { skills: ["alpha"] },
        entries: {
          main: { skills: ["alpha"] },
          coder: {},
          ＲＥＶＩＥＷＥＲ: { skills: [] },
        },
      },
    };
    expect(extractConfiguredAgentIds(config as never)).toEqual([
      "main",
      "coder",
      "reviewer",
    ]);
  });

  it("schedules skill search indexing for host and working-set agents on refresh", async () => {
    let scheduleSpy: ReturnType<typeof vi.fn> | undefined;
    createHookHandlersSpy.mockImplementationOnce(
      (deps: {
        qmdSkillIndex?: { schedule: (...args: unknown[]) => void };
      }) => {
        if (deps.qmdSkillIndex) {
          scheduleSpy = vi.spyOn(deps.qmdSkillIndex, "schedule");
        }
      },
    );

    const api = createApi({
      config: {
        agents: {
          entries: {
            main: {},
            coder: {},
            reviewer: {},
            ＲＵＮＴＩＭＥ: {},
          },
        },
      },
      pluginConfig: {
        qmd: { indexRefreshIntervalSeconds: 300 },
        skills: { workingSet: { agents: { writer: ["draft"] } } },
      },
    });

    createPlugin(api).register(api);
    await vi.waitFor(
      () => {
        expect(scheduleSpy).toHaveBeenCalledWith(
          "main",
          expect.objectContaining({
            skills: expect.any(Array),
            sourceRoots: expect.any(Array),
          }),
        );
        expect(scheduleSpy).toHaveBeenCalledWith(
          "coder",
          expect.objectContaining({
            skills: expect.any(Array),
            sourceRoots: expect.any(Array),
          }),
        );
        expect(scheduleSpy).toHaveBeenCalledWith(
          "reviewer",
          expect.objectContaining({
            skills: expect.any(Array),
            sourceRoots: expect.any(Array),
          }),
        );
        expect(scheduleSpy).toHaveBeenCalledWith(
          "writer",
          expect.objectContaining({
            skills: expect.any(Array),
            sourceRoots: expect.any(Array),
          }),
        );
        expect(scheduleSpy).toHaveBeenCalledWith(
          "runtime",
          expect.objectContaining({
            skills: expect.any(Array),
            sourceRoots: expect.any(Array),
          }),
        );
        expect(scheduleSpy).not.toHaveBeenCalledWith(
          "ＲＵＮＴＩＭＥ",
          expect.anything(),
        );
      },
      { timeout: 3000 },
    );
  });

  it("does not disclose scheduler errors or agent identifiers", async () => {
    const privateAgentId = "private-agent/customer/path";
    const failure = new Error("private scheduler detail");
    failure.name = privateAgentId;
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    createHookHandlersSpy.mockImplementationOnce(
      (deps: {
        qmdSkillIndex?: { schedule: (...args: unknown[]) => void };
      }) => {
        if (!deps.qmdSkillIndex) throw new Error("missing qmd skill index");
        vi.spyOn(deps.qmdSkillIndex, "schedule").mockImplementation(() => {
          throw failure;
        });
      },
    );
    const api = createApi({
      config: { agents: { entries: { [privateAgentId]: {} } } },
    });

    createPlugin(api).register(api);

    await vi.waitFor(() => {
      const receipt = warn.mock.calls.find(([message]) =>
        message.startsWith("failed to schedule qmd skill search index "),
      );
      expect(parseLogReceipt(receipt)).toEqual([
        "failed to schedule qmd skill search index",
        { errorType: "Error", scheduled: false },
      ]);
      expect(JSON.stringify(receipt)).not.toContain(privateAgentId);
      expect(JSON.stringify(receipt)).not.toContain(failure.message);
    });
  });

  function createPackageRootWithAssets(files: Record<string, string>): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-package-root-"));
    const assetsDir = path.join(root, "skills", "skill-harness", "assets");
    fs.mkdirSync(assetsDir, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(assetsDir, name), content);
    }
    return root;
  }

  it("initializes runtime directories without copying assets", () => {
    const dataRoot = path.join(stateDir, "plugins", "skill-harness");
    initializePluginDataRoot({ dataRoot });
    expect(fs.existsSync(path.join(dataRoot, "sessions"))).toBe(true);
    expect(fs.existsSync(path.join(dataRoot, "experiences"))).toBe(false);
  });

  it("does not copy legacy package sessions after migration is complete", () => {
    const packageRoot = createPackageRootWithAssets({
      "example.md": "example",
    });
    const oldSessions = path.join(packageRoot, "sessions");
    fs.mkdirSync(oldSessions, { recursive: true });
    fs.writeFileSync(
      path.join(oldSessions, "old-session.json"),
      '{"sessionId":"old-session"}',
    );
    fs.writeFileSync(path.join(oldSessions, "stats.json"), '{"old":true}');
    fs.writeFileSync(path.join(oldSessions, "review.json"), '{"old":true}');

    const dataRoot = path.join(stateDir, "plugins", "skill-harness");
    try {
      initializePluginDataRoot({ dataRoot, packageRoot });

      expect(
        fs.existsSync(path.join(dataRoot, "sessions", "old-session.json")),
      ).toBe(false);
      expect(fs.existsSync(path.join(dataRoot, "stats.json"))).toBe(false);
      expect(fs.existsSync(path.join(dataRoot, "review.json"))).toBe(false);
    } finally {
      fs.rmSync(packageRoot, { recursive: true, force: true });
    }
  });

  it("preserves host skill configuration and resolves only live plugin working sets", async () => {
    const apiConfig = {
      agents: {
        defaults: {
          skills: ["github", "weather"],
        },
        entries: {
          writer: { skills: ["docs-search"] },
          coder: {},
        },
      },
    };
    const runtimeConfig = {
      agents: {
        defaults: {
          skills: ["slack"],
        },
        entries: {
          main: { skills: ["acpx"] },
        },
      },
      plugins: {
        entries: {
          "skill-harness": {
            config: {
              skills: {
                workingSet: {
                  defaults: ["shared"],
                  agents: { main: ["live-agent"] },
                },
              },
            },
          },
        },
      },
    };
    const apiConfigBefore = structuredClone(apiConfig);
    const runtimeConfigBefore = structuredClone(runtimeConfig);
    const api = createApi({
      config: apiConfig,
      runtime: {
        config: {
          current: () => runtimeConfig,
        },
        state: {
          resolveStateDir: () => stateDir,
        },
      } as never,
    });
    const readFile = vi.spyOn(fs.promises, "readFile");

    createPlugin(api).register(api);
    const deps = createHookHandlersSpy.mock.calls[0][0];

    expect(await deps.getWorkingSetSkills("main")).toEqual([
      "live-agent",
      "shared",
    ]);
    expect(apiConfig).toEqual(apiConfigBefore);
    expect(runtimeConfig).toEqual(runtimeConfigBefore);
    expect(readFile).not.toHaveBeenCalled();
  });

  it("normalizes plugin entry keys and preserves registration override precedence", async () => {
    const api = createApi({
      config: {
        plugins: {
          entries: {
            " Skill-Harness ": {
              config: {
                skills: { workingSet: { defaults: ["host-snapshot"] } },
              },
            },
            "skill-harness": { enabled: true },
          },
        },
      },
      pluginConfig: {
        skills: { workingSet: { defaults: ["registration-override"] } },
      },
    });

    createPlugin(api).register(api);
    const deps = createHookHandlersSpy.mock.calls[0][0];
    expect(await deps.getWorkingSetSkills("main")).toEqual([
      "registration-override",
    ]);
  });

  it("observes normalized live updates and explicit clearing in the same instance", async () => {
    let runtimeConfig: Record<string, unknown> | undefined;
    const api = createApi({
      config: {
        plugins: {
          entries: {
            " Skill-Harness ": {
              config: {
                skills: { workingSet: { defaults: ["registration-default"] } },
              },
            },
          },
        },
      },
      runtime: {
        config: { current: () => runtimeConfig },
        state: { resolveStateDir: () => stateDir },
      } as never,
    });
    createPlugin(api).register(api);
    const deps = createHookHandlersSpy.mock.calls[0][0];
    expect(await deps.getWorkingSetSkills("main")).toEqual([
      "registration-default",
    ]);

    for (const [skills, expected] of [
      [{ workingSet: { defaults: ["live-default"] } }, ["live-default"]],
      [{ workingSet: { defaults: [] } }, []],
      [{}, []],
    ] as const) {
      runtimeConfig = {
        plugins: {
          entries: {
            " Skill-Harness ": { config: { skills } },
            "skill-harness": { enabled: true },
          },
        },
      };
      const before = structuredClone(runtimeConfig);
      expect(await deps.getWorkingSetSkills("main")).toEqual(expected);
      expect(runtimeConfig).toEqual(before);
    }
  });

  it("resolves an agent-specific working set for an NFKC-equivalent runtime agent ID", async () => {
    const runtimeConfig = {
      plugins: {
        entries: {
          "skill-harness": {
            config: {
              skills: {
                workingSet: {
                  defaults: ["shared"],
                  agents: { main: ["live-agent"] },
                },
              },
            },
          },
        },
      },
    };
    const api = createApi({
      runtime: {
        config: { current: () => runtimeConfig },
        state: { resolveStateDir: () => stateDir },
      } as never,
    });

    createPlugin(api).register(api);
    const deps = createHookHandlersSpy.mock.calls[0][0];

    expect(await deps.getWorkingSetSkills("main")).toEqual([
      "live-agent",
      "shared",
    ]);
    expect(await deps.getWorkingSetSkills("ＭＡＩＮ")).toEqual([
      "live-agent",
      "shared",
    ]);
  });

  it("refreshes removed working-set names and fails open on malformed live config", async () => {
    let runtimeFailure = false;
    let runtimeConfig: Record<string, unknown> = {
      plugins: {
        entries: {
          "skill-harness": {
            config: {
              skills: {
                workingSet: { agents: { main: ["skill-harness"] } },
              },
            },
          },
        },
      },
    };
    const api = createApi({
      runtime: {
        config: {
          current: () => {
            if (runtimeFailure) throw new Error("runtime unavailable");
            return runtimeConfig;
          },
        },
        state: { resolveStateDir: () => stateDir },
      } as never,
    });
    const readFile = vi.spyOn(fs.promises, "readFile");
    createPlugin(api).register(api);
    const deps = createHookHandlersSpy.mock.calls[0][0];

    expect(await deps.getWorkingSetSkills("main")).toEqual(["skill-harness"]);

    runtimeConfig = {
      plugins: {
        entries: {
          "skill-harness": {
            config: { skills: { workingSet: { agents: { main: [] } } } },
          },
        },
      },
    };
    expect(await deps.getWorkingSetSkills("main")).toEqual([]);

    runtimeConfig = {
      plugins: {
        entries: {
          "skill-harness": {
            config: { skills: { workingSet: { agents: [] } } },
          },
        },
      },
    };
    expect(await deps.getWorkingSetSkills("main")).toEqual([]);

    runtimeFailure = true;
    expect(await deps.getWorkingSetSkills("main")).toEqual([]);
    expect(readFile).not.toHaveBeenCalled();
  });

  it("does not disclose the agent identifier when live working-set resolution fails", async () => {
    const privateAgentId = "private-agent/customer/path";
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const resolve = createWorkingSetSkillsResolver(() => {
      const failure = new Error("runtime unavailable");
      failure.name = privateAgentId;
      throw failure;
    });

    await resolve(privateAgentId);

    const receipt = warn.mock.calls.find(([message]) =>
      message.startsWith("failed to resolve live working-set skills "),
    );
    expect(parseLogReceipt(receipt)).toEqual([
      "failed to resolve live working-set skills",
      {
        errorType: "Error",
        workingSetSkillCount: 0,
      },
    ]);
    expect(JSON.stringify(receipt)).not.toContain(privateAgentId);
  });

  it("resolves QMD provider baseUrl and apiKey dynamically from live OpenClaw config", () => {
    const apiConfig = {
      models: {
        providers: {
          bifrost: {
            baseUrl: "https://bifrost.home-infra.weii.cloud/openai/v1",
            apiKey: "bifrost-secret-token",
            models: [],
          },
        },
      },
    };
    const api = createApi({
      config: apiConfig,
      pluginConfig: {
        qmd: {
          embedding: {
            model: "bifrost/text-embedding-3-small",
          },
          expansion: {
            model: "bifrost/gpt-4o-mini",
          },
        },
      },
      runtime: {
        agent: { resolveAgentWorkspaceDir: () => stateDir },
        config: {
          current: () => ({
            ...apiConfig,
            plugins: {
              entries: { "skill-harness": { config: api.pluginConfig } },
            },
          }),
        },
        state: { resolveStateDir: () => stateDir },
      } as never,
    });

    createPlugin(api).register(api);

    expect(createHookHandlersSpy).toHaveBeenCalled();
    const deps = createHookHandlersSpy.mock.calls[0][0];
    const resolvedConfig = deps.config();
    expect(resolvedConfig.qmd.embedding.baseUrl).toBe(
      "https://bifrost.home-infra.weii.cloud/openai/v1",
    );
    expect(resolvedConfig.qmd.embedding.model).toBe("text-embedding-3-small");
    expect(resolvedConfig.qmd.embedding.apiKey).toBe("bifrost-secret-token");
    expect(resolvedConfig.qmd.expansion.baseUrl).toBe(
      "https://bifrost.home-infra.weii.cloud/openai/v1",
    );
    expect(resolvedConfig.qmd.expansion.model).toBe("gpt-4o-mini");
    expect(resolvedConfig.qmd.expansion.apiKey).toBe("bifrost-secret-token");
  });

  it("auto-registers nonempty catalogs only during full registration, never in read-only discovery modes", async () => {
    const skillDir = path.join(stateDir, "skills", "catalog-skill");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: catalog-skill\ndescription: Catalog fixture.\n---\nInstructions.\n",
    );
    const dataRoot = path.join(stateDir, "plugins", "skill-harness");

    for (const registrationMode of [
      "cli-metadata",
      "discovery",
      "tool-discovery",
    ] as const) {
      const api = createApi({
        registrationMode,
        pluginConfig: { qmd: { indexRefreshIntervalSeconds: 0 } },
      });
      createPlugin(api).register(api);
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(fs.existsSync(path.join(dataRoot, "skill-relations"))).toBe(false);
    expect(readRelationSources(dataRoot)).toBeUndefined();

    const fullApi = createApi({
      registrationMode: "full",
      pluginConfig: { qmd: { indexRefreshIntervalSeconds: 0 } },
    });
    createPlugin(fullApi).register(fullApi);

    await vi.waitFor(() => {
      const registry = readRelationSources(dataRoot);
      expect(registry).toBeDefined();
      expect(
        registry!.sources.some(
          (source) =>
            source.id.startsWith("local:") &&
            Object.values(source.skills).some(
              (binding) => binding.name === "catalog-skill",
            ),
        ),
      ).toBe(true);
    });
    expect(fs.statSync(relationSourcesPath(dataRoot)).mode & 0o777).toBe(0o600);
  });

  it("aborts in-flight relation source auto-registration on gateway_stop via its stop-owned signal", async () => {
    const skillDir = path.join(stateDir, "skills", "stop-skill");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: stop-skill\ndescription: Stop cancellation fixture.\n---\nInstructions.\n",
    );
    const dataRoot = path.join(stateDir, "plugins", "skill-harness");
    const relDir = path.join(dataRoot, "skill-relations");
    fs.mkdirSync(relDir, { recursive: true, mode: 0o700 });
    const lock = new FileLock(path.join(relDir, "graph.jsonl"));
    expect(await lock.acquire()).toBe(true);

    const listSpy = vi.spyOn(skills, "scanAvailableSkills");
    try {
      const api = createApi({
        registrationMode: "full",
        pluginConfig: { qmd: { indexRefreshIntervalSeconds: 0 } },
      });
      createPlugin(api).register(api);
      await vi.waitFor(() => expect(listSpy).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 30));

      const stop = api.on.mock.calls.find(
        ([name]) => name === "gateway_stop",
      )![1] as () => Promise<void>;
      const startedAt = performance.now();
      await stop();
      expect(performance.now() - startedAt).toBeLessThan(1_500);
      expect(fs.existsSync(relationSourcesPath(dataRoot))).toBe(false);
    } finally {
      lock.release();
    }
    expect(fs.existsSync(relationSourcesPath(dataRoot))).toBe(false);
  });
});
