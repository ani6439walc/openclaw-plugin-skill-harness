import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { resolveConfig, clampInt } from "./config.js";
import type { OpenClawConfig } from "../api.js";
import {
  DEFAULT_QUERY_MODE,
  DEFAULT_RELATION_RELEVANCE_THRESHOLD,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_RECENT_USER_TURNS,
  DEFAULT_RECENT_ASSISTANT_TURNS,
  DEFAULT_RECENT_USER_CHARS,
  DEFAULT_RECENT_ASSISTANT_CHARS,
} from "./constants.js";

describe("resolveConfig", () => {
  describe("routing.decision", () => {
    const defaults = {
      enabled: false,
      threshold: 0.5,
      timeoutMs: 1_500,
      minChars: 2,
    };

    it("defaults to disabled and fills partial settings", () => {
      expect(resolveConfig({}).routing.decision).toEqual(defaults);
      expect(
        resolveConfig({ routing: { decision: { enabled: true } } }).routing
          .decision,
      ).toEqual({ ...defaults, enabled: true });
    });

    it.each([
      {
        enabled: true,
        threshold: 0,
        timeoutMs: 100,
        minChars: 1,
      },
      {
        enabled: false,
        threshold: 1,
        timeoutMs: 30_000,
        minChars: 12,
      },
    ])("preserves valid settings %j", (decision) => {
      expect(resolveConfig({ routing: { decision } }).routing.decision).toEqual(
        decision,
      );
    });

    it.each([
      {
        enabled: "true",
        threshold: NaN,
        timeoutMs: 99,
        minChars: 0,
      },
      {
        enabled: null,
        threshold: Infinity,
        timeoutMs: 30_001,
        minChars: 1.5,
      },
      {
        enabled: 1,
        threshold: -0.1,
        timeoutMs: 100.5,
        minChars: "1",
      },
      {
        threshold: 1.1,
        timeoutMs: "100",
        minChars: Infinity,
      },
    ])("defaults invalid fields in %j", (decision) => {
      expect(resolveConfig({ routing: { decision } }).routing.decision).toEqual(
        defaults,
      );
    });

    it("rejects the retired routing key", () => {
      expect(() =>
        resolveConfig({ routing: { decisionGate: { enabled: true } } }),
      ).toThrow();
    });

    it("rejects the retired Decision context setting", () => {
      expect(() =>
        resolveConfig({ routing: { decision: { contextTurns: 2 } } }),
      ).toThrow(/contextTurns/);
    });

    it.each([null, false, [], { unknown: true }])(
      "rejects invalid blocks %j",
      (decision) => {
        expect(() => resolveConfig({ routing: { decision } })).toThrow();
      },
    );
  });

  it("defaults minTriggerChars to 5 and accepts positive integers", () => {
    expect(resolveConfig({}).routing.minTriggerChars).toBe(5);
    expect(
      resolveConfig({ routing: { minTriggerChars: 1 } }).routing
        .minTriggerChars,
    ).toBe(1);
    expect(
      resolveConfig({ routing: { minTriggerChars: 20 } }).routing
        .minTriggerChars,
    ).toBe(20);
  });

  it.each([0, -1, 1.5, NaN, Infinity, "2", null])(
    "defaults invalid minTriggerChars=%s to 5",
    (minTriggerChars) => {
      expect(
        resolveConfig({ routing: { minTriggerChars } }).routing.minTriggerChars,
      ).toBe(5);
    },
  );

  it("declares the minimum trigger length in the public manifest", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"),
    );
    expect(
      manifest.configSchema.properties.routing.properties.minTriggerChars,
    ).toMatchObject({
      type: "integer",
      minimum: 1,
      default: 5,
    });
  });

  it.each([undefined, "", "   ", 42])(
    "omits invalid or absent embedding cache directories: %s",
    (embeddingCacheDir) => {
      expect(
        resolveConfig({ qmd: { embeddingCacheDir } }).qmd,
      ).not.toHaveProperty("embeddingCacheDir");
    },
  );

  it("preserves the trimmed shared cache path and explicit Voyage dimension", () => {
    const result = resolveConfig(
      {
        qmd: {
          embeddingCacheDir: "  /dev/shm/qmd-embeddings  ",
          embedding: { model: "voyageai/voyage-4", dimension: 1024 },
        },
      },
      { env: { VOYAGE_API_KEY: "voyage-key" } },
    );
    expect(result.qmd.embeddingCacheDir).toBe("/dev/shm/qmd-embeddings");
    expect(result.qmd.embedding).toEqual({
      baseUrl: "https://api.voyageai.com/v1",
      model: "voyage-4",
      apiKey: "voyage-key",
      dimension: 1024,
    });
    expect(
      resolveConfig({ qmd: { embedding: { model: "voyageai/voyage-4" } } }).qmd
        .embedding.dimension,
    ).toBe(1536);
  });

  it("declares an optional nonblank cache path in the public manifest", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"),
    );
    const qmd = manifest.configSchema.properties.qmd;
    expect(qmd.required).not.toContain("embeddingCacheDir");
    expect(qmd.properties.embeddingCacheDir.type).toBe("string");
    expect(qmd.properties.embeddingCacheDir.minLength).toBe(1);
    const nonblank = new RegExp(qmd.properties.embeddingCacheDir.pattern);
    expect(nonblank.test(" \t ")).toBe(false);
    expect(nonblank.test(" /tmp/cache ")).toBe(true);
  });

  describe("default values", () => {
    it("declares the working-set manifest contract with no configured default", () => {
      const manifest = JSON.parse(
        readFileSync(
          new URL("../openclaw.plugin.json", import.meta.url),
          "utf8",
        ),
      ) as {
        configSchema: {
          properties: {
            skills: {
              properties: Record<string, unknown>;
            };
            routing: {
              properties: Record<string, unknown>;
            };
            [key: string]: unknown;
          };
        };
      };

      expect(
        manifest.configSchema.properties.skills.properties.workingSet,
      ).toMatchObject({
        type: "object",
        additionalProperties: false,
        properties: {
          defaults: { type: "array", items: { type: "string" } },
          agents: {
            type: "object",
            additionalProperties: { type: "array", items: { type: "string" } },
          },
        },
      });
      expect(manifest.configSchema.properties.skills.properties).toMatchObject({
        includeWorkspaceSkills: {
          type: "boolean",
          default: true,
        },
        includeWorkshopSkills: {
          type: "boolean",
          default: true,
        },
        suppressNativeSkillPrompt: {
          type: "boolean",
          default: true,
        },
      });
      expect(resolveConfig({}).skills.search.collectionWeights).toEqual({
        meta: 3,
        body: 2,
        references: 1,
      });
    });

    it("should use default values for empty config", () => {
      const result = resolveConfig({});
      expect(result.routing.scope.agents).toEqual(["main"]);
      expect(result.routing.scope.chatTypes).toEqual(["direct"]);
      expect(result.routing.scope.allowedChatIds).toEqual([]);
      expect(result.routing.scope.deniedChatIds).toEqual([]);

      expect(result.routing).not.toHaveProperty("experiences");

      expect(result.routing.queryMode).toBe(DEFAULT_QUERY_MODE);
      expect(result.routing.timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
      expect(result.routing).not.toHaveProperty("thinking");
      expect(result.routing).not.toHaveProperty("model");
      expect(result.routing).not.toHaveProperty("modelFallback");
      expect(result.routing.contextWindow.user.turns).toBe(
        DEFAULT_RECENT_USER_TURNS,
      );
      expect(result.routing.contextWindow.assistant.turns).toBe(
        DEFAULT_RECENT_ASSISTANT_TURNS,
      );
      expect(result.routing.contextWindow.user.chars).toBe(
        DEFAULT_RECENT_USER_CHARS,
      );
      expect(result.routing.contextWindow.assistant.chars).toBe(
        DEFAULT_RECENT_ASSISTANT_CHARS,
      );

      expect(result.skills.search.collectionWeights).toEqual({
        meta: 3,
        body: 2,
        references: 1,
      });

      expect(result.qmd.timeoutMs).toBe(15_000);
      expect(result.qmd.indexRefreshIntervalSeconds).toBe(300);
      expect(result.qmd.embedding).toEqual({
        baseUrl: "",
        model: "",
        dimension: 1536,
      });
      expect(result.qmd.expansion).toEqual({
        baseUrl: "",
        model: "",
      });

      expect(result.review).toMatchObject({
        enabled: false,
        model: undefined,
        modelFallback: undefined,
        thinking: "medium",
        timeoutSeconds: 300,
        triggers: {
          relationHealthCheck: { everyTurns: 10 },
        },
      });

      expect(result).not.toHaveProperty("agents");
      expect(result).not.toHaveProperty("allowedChatTypes");
      expect(result).not.toHaveProperty("model");
      expect(result).not.toHaveProperty("instruction");
    });

    it("should handle empty object loading", () => {
      const result = resolveConfig({});
      expect(result.routing.scope.allowedChatIds).toEqual([]);
      expect(result.routing.scope.deniedChatIds).toEqual([]);
      expect(result.routing).not.toHaveProperty("model");
      expect(result.routing).not.toHaveProperty("modelFallback");
      expect(result.decisionModel).toBeUndefined();
      expect(result).not.toHaveProperty("jev");
    });

    it("should use default values for non-object config", () => {
      for (const raw of [undefined, null, "invalid", []]) {
        const result = resolveConfig(raw);
        expect(result.routing.scope.agents).toEqual(["main"]);
        expect(result.routing.scope.chatTypes).toEqual(["direct"]);
        expect(result.routing.queryMode).toBe(DEFAULT_QUERY_MODE);
        expect(result.routing.timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
      }
    });
  });

  describe("skill candidates", () => {
    it("does not retain an independent candidate pool cap", () => {
      const candidates = resolveConfig({}).routing.skills;
      expect(candidates).not.toHaveProperty("maxPoolSize");
      expect(() =>
        resolveConfig({ routing: { skillCandidates: { maxPoolSize: 12 } } }),
      ).toThrow();
    });
  });

  describe("skills", () => {
    it("resolves absolute shared roots in configured order and removes duplicates", () => {
      expect(
        resolveConfig({
          skills: {
            sharedRoots: [" /srv/skills ", "/srv/skills", "/opt/shared-skills"],
          },
        }).skills,
      ).toMatchObject({
        sharedRoots: ["/srv/skills", "/opt/shared-skills"],
        suppressNativeExtraDirs: true,
      });
    });

    it("rejects relative and tilde shared roots", () => {
      expect(() =>
        resolveConfig({ skills: { sharedRoots: ["skills"] } }),
      ).toThrow();
      expect(() =>
        resolveConfig({ skills: { sharedRoots: ["~/skills"] } }),
      ).toThrow();
    });
  });

  describe("skills working set and flags", () => {
    it("canonicalizes agent and skill names and resolves agent-specific names before defaults", () => {
      const result = resolveConfig({
        skills: {
          workingSet: {
            defaults: [" Shared ", "general", "Ｓｈａｒｅｄ"],
            agents: {
              " Writer ": [" Draft ", "shared", "DRAFT"],
            },
          },
        },
      });

      expect(result.skills.workingSet).toEqual({
        defaults: ["shared", "general"],
        agents: { writer: ["draft", "shared", "general"] },
      });
      expect(result.skills.includeWorkspaceSkills).toBe(true);
      expect(result.skills.includeWorkshopSkills).toBe(true);
      expect(result.skills.suppressNativeSkillPrompt).toBe(true);
    });

    it("resolves includeWorkspaceSkills with default true and respects boolean setting", () => {
      expect(resolveConfig({}).skills.includeWorkspaceSkills).toBe(true);
      expect(
        resolveConfig({
          skills: { includeWorkspaceSkills: false },
        }).skills.includeWorkspaceSkills,
      ).toBe(false);
    });

    it("resolves includeWorkshopSkills with default true and respects boolean setting", () => {
      expect(resolveConfig({}).skills.includeWorkshopSkills).toBe(true);
      expect(
        resolveConfig({
          skills: { includeWorkshopSkills: false },
        }).skills.includeWorkshopSkills,
      ).toBe(false);
    });

    it("resolves suppressNativeSkillPrompt with default true and respects boolean setting", () => {
      expect(resolveConfig({}).skills.suppressNativeSkillPrompt).toBe(true);
      expect(
        resolveConfig({
          skills: { suppressNativeSkillPrompt: false },
        }).skills.suppressNativeSkillPrompt,
      ).toBe(false);
    });

    it("rejects malformed working-set objects and colliding canonical agent IDs", () => {
      expect(() =>
        resolveConfig({ skills: { workingSet: { agents: [] } } }),
      ).toThrow();
      expect(() =>
        resolveConfig({ skills: { workingSet: { unexpected: [] } } }),
      ).toThrow();
      expect(() =>
        resolveConfig({
          skills: {
            workingSet: {
              agents: { Writer: ["draft"], " writer ": ["review"] },
            },
          },
        }),
      ).toThrow();
    });

    it.each([
      { defaults: ["shared", 42] },
      { agents: { writer: ["draft", false] } },
    ])("rejects malformed working-set list members", (workingSet) => {
      expect(() => resolveConfig({ skills: { workingSet } })).toThrow();
    });
  });

  describe("routing", () => {
    it("rejects retired experience routing even with default values", () => {
      expect(() => resolveConfig({ routing: { experiences: {} } })).toThrow();
    });

    it("ignores legacy intents and thresholds gracefully", () => {
      const resolved = resolveConfig({
        routing: {
          intents: {
            keyword: { directRouteMinScore: 0.8 },
          },
          thresholds: {
            directRouteMinScore: 0.9,
          },
        } as never,
      });
      expect(
        (resolved.routing as Record<string, unknown>).intents,
      ).toBeUndefined();
      expect(
        (resolved.routing as Record<string, unknown>).thresholds,
      ).toBeUndefined();
    });

    it("rejects null routing settings", () => {
      expect(() => resolveConfig({ routing: null })).toThrow();
    });

    it("documents mandatory QMD configuration before Quick Start enables the plugin", () => {
      const manifest = JSON.parse(
        readFileSync(
          new URL("../openclaw.plugin.json", import.meta.url),
          "utf8",
        ),
      ) as {
        configSchema: {
          required?: string[];
          properties: {
            qmd: {
              required?: string[];
              properties: Record<string, { required?: string[] }>;
            };
          };
        };
      };
      const readme = readFileSync(
        new URL("../README.md", import.meta.url),
        "utf8",
      );
      const quickStartEnd = readme.indexOf("\n## What it solves");
      const quickStart = readme.slice(0, quickStartEnd);

      expect(manifest.configSchema.required).toContain("qmd");
      expect(manifest.configSchema.properties.qmd.required).toEqual([
        "embedding",
        "expansion",
      ]);
      expect(
        manifest.configSchema.properties.qmd.properties,
      ).not.toHaveProperty("rerank");
      for (const endpoint of ["embedding", "expansion"]) {
        expect(
          manifest.configSchema.properties.qmd.properties[endpoint]?.required,
        ).toEqual(["model"]);
      }
      expect(quickStart).toContain("qmd: {");
      expect(quickStart.indexOf("qmd: {")).toBeLessThan(
        quickStart.indexOf("openclaw plugins doctor"),
      );
    });

    it("uses the QMD timeout by default and accepts inline remote credentials", () => {
      const result = resolveConfig({
        routing: {
          classifier: {
            timeoutMs: 8_000,
          },
        },
        qmd: {
          embedding: {
            baseUrl: "https://embedding.example.test/v1",
            model: "embedding-model",
            apiKey: "embedding-key",
            dimension: 768,
          },
          expansion: {
            baseUrl: "https://llm.example.test/v1",
            model: "expand-model",
            apiKey: "expand-key",
          },
        },
      });

      expect(result.qmd).toEqual({
        timeoutMs: 15_000,
        indexRefreshIntervalSeconds: 300,
        embedding: {
          baseUrl: "https://embedding.example.test/v1",
          model: "embedding-model",
          apiKey: "embedding-key",
          dimension: 768,
        },
        expansion: {
          baseUrl: "https://llm.example.test/v1",
          model: "expand-model",
          apiKey: "expand-key",
        },
      });
    });

    it("resolves baseUrl and apiKey dynamically from OpenClaw provider config when omitted", () => {
      const mockOpenClawConfig = {
        models: {
          providers: {
            bifrost: {
              baseUrl: "https://bifrost.home-infra.weii.cloud/openai/v1",
              apiKey: "bifrost-key-123",
              models: [],
            },
          },
        },
      } as unknown as OpenClawConfig;

      const result = resolveConfig(
        {
          qmd: {
            embedding: {
              model: "bifrost/text-embedding-3-small",
            },
            expansion: {
              model: "bifrost/gpt-4o-mini",
            },
          },
        },
        { openClawConfig: mockOpenClawConfig },
      );

      expect(result.qmd.embedding).toEqual({
        baseUrl: "https://bifrost.home-infra.weii.cloud/openai/v1",
        model: "text-embedding-3-small",
        apiKey: "bifrost-key-123",
        dimension: 1536,
      });
      expect(result.qmd.expansion).toEqual({
        baseUrl: "https://bifrost.home-infra.weii.cloud/openai/v1",
        model: "gpt-4o-mini",
        apiKey: "bifrost-key-123",
      });
    });

    it("preserves explicit dimension override for embedding", () => {
      const result = resolveConfig({
        qmd: {
          embedding: {
            baseUrl: "https://example.com/v1",
            model: "custom-embed",
            dimension: 768,
          },
          expansion: {
            baseUrl: "https://example.com/v1",
            model: "custom-expand",
          },
        },
      });

      expect(result.qmd.embedding.dimension).toBe(768);
    });

    it("resolves optional qmd.jev endpoint and normalizes baseUrl while preserving expansion LLM", () => {
      const mockConfig = {
        models: {
          providers: {
            openrouter: {
              baseUrl: "https://openrouter.ai/api/v1",
              apiKey: "or-key",
            },
          },
        },
      } as unknown as OpenClawConfig;

      const result = resolveConfig(
        {
          qmd: {
            embedding: {
              baseUrl: "https://example.com/v1",
              model: "embed-model",
            },
            expansion: {
              baseUrl: "https://example.com/v1",
              model: "gemini-flash",
              apiKey: "gemini-key",
            },
            jev: {
              model: "openrouter/typesafe/jev-latest",
            },
          },
        },
        { openClawConfig: mockConfig },
      );

      expect(result.qmd.expansion).toEqual({
        baseUrl: "https://example.com/v1",
        model: "gemini-flash",
        apiKey: "gemini-key",
      });
      expect(result.qmd.jev).toEqual({
        baseUrl: "https://openrouter.ai/api",
        model: "typesafe/jev-latest",
        apiKey: "or-key",
      });
    });

    it.each(["decisionModel", "qmd.jev"])(
      "requires a nonempty model for present %s endpoints",
      (field) => {
        for (const endpoint of [
          {},
          { apiKey: "key" },
          { model: "   " },
          { model: 42 },
          { model: "jev", baseUrl: 4 },
          null,
        ]) {
          const raw =
            field === "decisionModel"
              ? { decisionModel: endpoint }
              : { qmd: { jev: endpoint } };
          expect(() => resolveConfig(raw)).toThrow();
        }
      },
    );

    it("resolves the plugin decision endpoint without configuring QMD Jev", () => {
      const result = resolveConfig(
        { decisionModel: { model: "openrouter/typesafe/jev-latest" } },
        {
          openClawConfig: {
            models: {
              providers: {
                openrouter: {
                  baseUrl: "https://openrouter.ai/api/v1",
                  apiKey: "or-key",
                },
              },
            },
          } as unknown as OpenClawConfig,
        },
      );
      expect(result.decisionModel).toEqual({
        baseUrl: "https://openrouter.ai/api",
        model: "typesafe/jev-latest",
        apiKey: "or-key",
      });
      expect(result.qmd.jev).toBeUndefined();
      expect(result).not.toHaveProperty("jev");
    });

    it("resolves independent QMD and plugin endpoints without cross-fallback", () => {
      const result = resolveConfig({
        qmd: {
          jev: {
            model: "qmd-provider/jev",
            apiKey: "qmd-key",
            baseUrl: "https://qmd.test/v1",
          },
        },
        decisionModel: {
          model: "decision-provider/jev",
          apiKey: "decision-key",
          baseUrl: "https://decision.test/v1",
        },
      });
      expect(result.qmd.jev).toEqual({
        model: "jev",
        apiKey: "qmd-key",
        baseUrl: "https://qmd.test",
      });
      expect(result.decisionModel).toEqual({
        model: "jev",
        apiKey: "decision-key",
        baseUrl: "https://decision.test",
      });
      expect(
        resolveConfig({ qmd: { jev: { model: "jev" } } }).decisionModel,
      ).toBeUndefined();
    });

    it("ignores retired root jev without consuming or forwarding it", () => {
      const result = resolveConfig({
        jev: { model: "retired/jev", apiKey: "retired-key" },
      });
      expect(result).not.toHaveProperty("jev");
      expect(result.decisionModel).toBeUndefined();
      expect(result.qmd.jev).toBeUndefined();
    });

    it("resolves SecretRef and provider environment keys independently", () => {
      const result = resolveConfig(
        {
          qmd: {
            embedding: {
              model: "custom/embed",
              apiKey: {
                source: "env",
                provider: "default",
                id: "EMBED_SECRET",
              },
            },
            jev: {
              model: "qmd-provider/jev",
              apiKey: { source: "env", id: "QMD_SECRET" },
            },
          },
          decisionModel: {
            model: "typesafe/jev",
            apiKey: { source: "env", id: "DECISION_SECRET" },
          },
        },
        {
          env: {
            EMBED_SECRET: "embed-val",
            QMD_SECRET: "qmd-val",
            DECISION_SECRET: "decision-val",
          },
        },
      );
      expect(result.qmd.embedding.apiKey).toBe("embed-val");
      expect(result.qmd.jev?.apiKey).toBe("qmd-val");
      expect(result.decisionModel?.apiKey).toBe("decision-val");
      expect(
        resolveConfig(
          { decisionModel: { model: "typesafe/jev" } },
          { env: { TYPESAFE_API_KEY: "env-key" } },
        ).decisionModel?.apiKey,
      ).toBe("env-key");
    });

    it("resolves default skills.search weights and index refresh interval", () => {
      const manifest = JSON.parse(
        readFileSync(
          new URL("../openclaw.plugin.json", import.meta.url),
          "utf8",
        ),
      ) as {
        configSchema: {
          properties: {
            qmd: {
              properties: {
                indexRefreshIntervalSeconds: { default?: number };
                embedding?: {
                  properties: {
                    dimension?: { default?: number };
                  };
                };
              };
            };
            skills?: {
              properties: {
                search?: {
                  properties: {
                    collectionWeights?: {
                      properties: {
                        meta: { default?: number };
                      };
                    };
                  };
                };
              };
            };
          };
        };
      };
      expect(resolveConfig({}).skills.search).toEqual({
        collectionWeights: { meta: 3, body: 2, references: 1 },
      });
      expect(resolveConfig({}).qmd.indexRefreshIntervalSeconds).toBe(300);
      expect(resolveConfig({}).qmd.embedding.dimension).toBe(1536);
      expect(
        manifest.configSchema.properties.qmd.properties.embedding?.properties
          .dimension?.default,
      ).toBe(1536);
      expect(
        manifest.configSchema.properties.qmd.properties
          .indexRefreshIntervalSeconds.default,
      ).toBe(300);
      expect(
        manifest.configSchema.properties.skills?.properties.search?.properties
          .collectionWeights?.properties.meta.default,
      ).toBe(3);
    });

    it("accepts custom skills.search collection weights", () => {
      expect(
        resolveConfig({
          skills: {
            search: {
              collectionWeights: { meta: 2, body: 1.5, references: 0.5 },
            },
          },
          qmd: {
            embedding: {
              baseUrl: "https://embedding.example.test/v1",
              model: "e",
            },
            expansion: {
              baseUrl: "https://llm.example.test/v1",
              model: "x",
            },
          },
        }).skills.search,
      ).toEqual({
        collectionWeights: { meta: 2, body: 1.5, references: 0.5 },
      });
    });

    it("rejects non-positive skills.search collection weights", () => {
      expect(() =>
        resolveConfig({
          skills: {
            search: {
              collectionWeights: { meta: 0 },
            },
          },
          qmd: {
            embedding: {
              baseUrl: "https://embedding.example.test/v1",
              model: "e",
            },
            expansion: {
              baseUrl: "https://llm.example.test/v1",
              model: "x",
            },
          },
        }),
      ).toThrow();
      expect(() =>
        resolveConfig({
          skills: {
            search: {
              collectionWeights: { references: -1 },
            },
          },
          qmd: {
            embedding: {
              baseUrl: "https://embedding.example.test/v1",
              model: "e",
            },
            expansion: {
              baseUrl: "https://llm.example.test/v1",
              model: "x",
            },
          },
        }),
      ).toThrow();
    });
  });

  describe("review", () => {
    it("parses and clamps review and trigger settings", () => {
      const result = resolveConfig({
        review: {
          enabled: true,
          model: "google/gemini-3-flash",
          modelFallback: "openai/gpt-5-mini",
          thinking: "high",
          timeoutSeconds: 600,
          triggers: {
            relationHealthCheck: { everyTurns: 0 },
          },
        },
      });

      expect(result.review).toMatchObject({
        enabled: true,
        model: "google/gemini-3-flash",
        modelFallback: "openai/gpt-5-mini",
        thinking: "high",
        timeoutSeconds: 600,
        triggers: {
          relationHealthCheck: { everyTurns: 1 },
        },
      });
    });

    it.each([
      "routingUncertainty",
      "capabilityFit",
      "experienceHealthCheck",
      "intentHealthCheck",
      "successfulPattern",
      "skillPlacement",
    ])("rejects unsupported Review trigger %s", (key) => {
      expect(() =>
        resolveConfig({
          review: {
            enabled: true,
            triggers: {
              relationHealthCheck: { everyTurns: 3 },
              [key]: {},
            },
          },
        }),
      ).toThrow();
    });

    it("rejects the retired relation health enable switch", () => {
      expect(() =>
        resolveConfig({
          review: { triggers: { relationHealthCheck: { enabled: false } } },
        }),
      ).toThrow();
    });

    it("omits retired keyword coverage settings", () => {
      expect(
        resolveConfig({
          review: { keywordCoverage: { everyAcceptedTurns: 50 } },
        }).review,
      ).not.toHaveProperty("keywordCoverage");
    });

    it("falls back for invalid review thinking levels", () => {
      const result = resolveConfig({
        review: { thinking: "invalid" as never },
      });

      expect(result.review.thinking).toBe("medium");
    });

    it("ignores legacy evolution config after the review rename", () => {
      const result = resolveConfig({
        evolution: { enabled: true, model: "legacy/model" },
      });

      expect(result.review.enabled).toBe(false);
      expect(result.review.model).toBeUndefined();
      expect(result).not.toHaveProperty("evolution");
    });

    it("ignores retired lowEffortRoutingMode setting", () => {
      const result = resolveConfig({ lowEffortRoutingMode: "off" });

      expect(result).not.toHaveProperty("lowEffortRoutingMode");
    });
  });

  describe("removed instruction writer configuration", () => {
    it("ignores instruction settings instead of hydrating a public writer config", () => {
      const result = resolveConfig({
        instruction: {
          enabled: true,
          model: "google/gemini-3-flash",
          modelFallback: "openai/gpt-5-mini",
          thinking: "high",
          timeoutMs: 700000,
          triggers: { ignored: true },
        },
      });

      expect(result).not.toHaveProperty("instruction");
    });
  });

  describe("curation", () => {
    it("ignores removed curation settings", () => {
      expect(resolveConfig({ curation: { enabled: true } })).not.toHaveProperty(
        "curation",
      );
    });
  });

  describe("enum validation", () => {
    it("should accept valid queryMode values", () => {
      const messageResult = resolveConfig({
        routing: { queryMode: "message" },
      });
      expect(messageResult.routing.queryMode).toBe("message");

      const recentResult = resolveConfig({
        routing: { queryMode: "recent" },
      });
      expect(recentResult.routing.queryMode).toBe("recent");

      const fullResult = resolveConfig({
        routing: { queryMode: "full" },
      });
      expect(fullResult.routing.queryMode).toBe("full");
    });

    it("should fall back to default for invalid queryMode", () => {
      const result = resolveConfig({
        routing: { queryMode: "invalid" as never },
      });
      expect(result.routing.queryMode).toBe(DEFAULT_QUERY_MODE);
    });

    it("should use default when queryMode is undefined", () => {
      const result = resolveConfig({});
      expect(result.routing.queryMode).toBe(DEFAULT_QUERY_MODE);
    });
  });

  describe("retired configuration", () => {
    it("ignores intentDeny", () => {
      expect(
        resolveConfig({ intentDeny: { main: ["chat"] } }),
      ).not.toHaveProperty("intentDeny");
    });

    it("ignores nested timeoutMs settings", () => {
      const result = resolveConfig({
        review: { timeoutMs: 1 },
      });

      expect(result.review.timeoutSeconds).toBe(300);
    });
  });

  describe("clampInt behavior", () => {
    it("should clamp classifier timeoutMs within bounds (1000-60000)", () => {
      const lowResult = resolveConfig({
        routing: { timeoutMs: 100 },
      });
      expect(lowResult.routing.timeoutMs).toBe(1_000);

      const highResult = resolveConfig({
        routing: { timeoutMs: 200000 },
      });
      expect(highResult.routing.timeoutMs).toBe(60_000);

      const validResult = resolveConfig({
        routing: { timeoutMs: 5000 },
      });
      expect(validResult.routing.timeoutMs).toBe(5000);
    });

    it("should clamp contextWindow.user.turns within bounds (0-20)", () => {
      const lowResult = resolveConfig({
        routing: {
          contextWindow: { user: { turns: -5 }, assistant: {} } as never,
        },
      });
      expect(lowResult.routing.contextWindow.user.turns).toBe(0);

      const highResult = resolveConfig({
        routing: {
          contextWindow: { user: { turns: 50 }, assistant: {} } as never,
        },
      });
      expect(highResult.routing.contextWindow.user.turns).toBe(20);

      const validResult = resolveConfig({
        routing: {
          contextWindow: { user: { turns: 10 }, assistant: {} } as never,
        },
      });
      expect(validResult.routing.contextWindow.user.turns).toBe(10);
    });

    it("should clamp contextWindow.assistant.turns within bounds (0-10)", () => {
      const lowResult = resolveConfig({
        routing: {
          contextWindow: { user: {}, assistant: { turns: -1 } } as never,
        },
      });
      expect(lowResult.routing.contextWindow.assistant.turns).toBe(0);

      const highResult = resolveConfig({
        routing: {
          contextWindow: { user: {}, assistant: { turns: 20 } } as never,
        },
      });
      expect(highResult.routing.contextWindow.assistant.turns).toBe(10);

      const validResult = resolveConfig({
        routing: {
          contextWindow: { user: {}, assistant: { turns: 5 } } as never,
        },
      });
      expect(validResult.routing.contextWindow.assistant.turns).toBe(5);
    });

    it("should clamp contextWindow.user.chars within bounds (40-2000)", () => {
      const lowResult = resolveConfig({
        routing: {
          contextWindow: { user: { chars: 10 }, assistant: {} } as never,
        },
      });
      expect(lowResult.routing.contextWindow.user.chars).toBe(40);

      const highResult = resolveConfig({
        routing: {
          contextWindow: { user: { chars: 5000 }, assistant: {} } as never,
        },
      });
      expect(highResult.routing.contextWindow.user.chars).toBe(2000);

      const validResult = resolveConfig({
        routing: {
          contextWindow: { user: { chars: 500 }, assistant: {} } as never,
        },
      });
      expect(validResult.routing.contextWindow.user.chars).toBe(500);
    });

    it("should clamp contextWindow.assistant.chars within bounds (40-2000)", () => {
      const lowResult = resolveConfig({
        routing: {
          contextWindow: { user: {}, assistant: { chars: 20 } } as never,
        },
      });
      expect(lowResult.routing.contextWindow.assistant.chars).toBe(40);

      const highResult = resolveConfig({
        routing: {
          contextWindow: { user: {}, assistant: { chars: 5000 } } as never,
        },
      });
      expect(highResult.routing.contextWindow.assistant.chars).toBe(2000);

      const validResult = resolveConfig({
        routing: {
          contextWindow: { user: {}, assistant: { chars: 300 } } as never,
        },
      });
      expect(validResult.routing.contextWindow.assistant.chars).toBe(300);
    });

    it("should use default for NaN values", () => {
      const result = resolveConfig({
        routing: { timeoutMs: NaN as never },
      });
      expect(result.routing.timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
    });

    it("should use default for undefined numeric values", () => {
      const result = resolveConfig({
        routing: { timeoutMs: undefined },
      });
      expect(result.routing.timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
    });

    it("should use default for invalid primitive numeric values", () => {
      const result = resolveConfig({
        routing: {
          timeoutMs: "5000" as never,
          contextWindow: {
            user: { turns: "3" as never, chars: false as never },
            assistant: { turns: {} as never, chars: [] as never },
          },
        },
      });
      expect(result.routing.timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
      expect(result.routing.contextWindow.user.turns).toBe(
        DEFAULT_RECENT_USER_TURNS,
      );
      expect(result.routing.contextWindow.user.chars).toBe(
        DEFAULT_RECENT_USER_CHARS,
      );
      expect(result.routing.contextWindow.assistant.turns).toBe(
        DEFAULT_RECENT_ASSISTANT_TURNS,
      );
      expect(result.routing.contextWindow.assistant.chars).toBe(
        DEFAULT_RECENT_ASSISTANT_CHARS,
      );
    });
  });

  describe("routing.scope string array fields", () => {
    it("should parse agents as string array", () => {
      const result = resolveConfig({
        routing: { scope: { agents: ["agent1", "agent2"] } },
      });
      expect(result.routing.scope.agents).toEqual(["agent1", "agent2"]);
    });

    it("should trim and filter empty strings in agents", () => {
      const result = resolveConfig({
        routing: { scope: { agents: ["  agent1  ", "", "  ", "agent2"] } },
      });
      expect(result.routing.scope.agents).toEqual(["agent1", "agent2"]);
    });

    it("should convert single string to array", () => {
      const result = resolveConfig({
        routing: { scope: { agents: "singleAgent" } },
      });
      expect(result.routing.scope.agents).toEqual(["singleAgent"]);
    });

    it("should use default for empty agents array", () => {
      const result = resolveConfig({ routing: { scope: { agents: [] } } });
      expect(result.routing.scope.agents).toEqual(["main"]);
    });

    it("should parse allowedChatIds as string array", () => {
      const result = resolveConfig({
        routing: { scope: { allowedChatIds: ["id1", "id2"] } },
      });
      expect(result.routing.scope.allowedChatIds).toEqual(["id1", "id2"]);
    });

    it("should parse deniedChatIds as string array", () => {
      const result = resolveConfig({
        routing: { scope: { deniedChatIds: ["id1", "id2"] } },
      });
      expect(result.routing.scope.deniedChatIds).toEqual(["id1", "id2"]);
    });

    it("should parse chatTypes as string array", () => {
      const result = resolveConfig({
        routing: { scope: { chatTypes: ["direct", "group"] } },
      });
      expect(result.routing.scope.chatTypes).toEqual(["direct", "group"]);
    });

    it("should fall back for invalid primitive string and array fields", () => {
      const result = resolveConfig({
        routing: {
          scope: {
            agents: 123,
            chatTypes: false,
            allowedChatIds: {},
            deniedChatIds: 0,
          },
        } as never,
      });
      expect(result.routing.scope.agents).toEqual(["main"]);
      expect(result.routing.scope.chatTypes).toEqual(["direct"]);
      expect(result.routing.scope.allowedChatIds).toEqual([]);
      expect(result.routing.scope.deniedChatIds).toEqual([]);
      expect(result.routing).not.toHaveProperty("model");
      expect(result.routing).not.toHaveProperty("modelFallback");
    });
  });

  describe("removed settings", () => {
    it("should ignore the removed complexityPrompts setting", () => {
      const result = resolveConfig({
        complexityPrompts: {
          low: "Custom low prompt",
          medium: "Custom medium prompt",
          high: "Custom high prompt",
        },
      });

      expect(result).not.toHaveProperty("complexityPrompts");
    });
  });

  describe("skillCandidates", () => {
    it("resolves the complete default policy for legacy routing config", () => {
      expect(resolveConfig({}).routing.skills).toEqual({
        related: { relevanceThreshold: 0.8 },
        search: { minCandidateScore: 0.6, timeoutMs: 15_000 },
        nameMatch: {
          maxEditDistance: 2,
          minJaccardScore: 0.5,
          genericTokens: [],
        },
        relevanceThreshold: 0.6,
        maxInjectedSkills: 8,
      });
    });

    it("rejects the removed relation switch and unknown relation settings", () => {
      for (const related of [
        { enabled: true },
        { enabled: false },
        { force: true },
      ]) {
        expect(() =>
          resolveConfig({ routing: { skills: { related } } }),
        ).toThrow();
      }
    });

    it("defaults relation settings without an enable switch", () => {
      expect(DEFAULT_RELATION_RELEVANCE_THRESHOLD).toBe(0.8);
      expect(
        resolveConfig({ routing: { skills: { related: {} } } }).routing.skills
          .related,
      ).toEqual({ relevanceThreshold: DEFAULT_RELATION_RELEVANCE_THRESHOLD });
    });

    it.each([0, 0.4, 1])(
      "accepts relation relevance threshold %s",
      (threshold) => {
        expect(
          resolveConfig({
            routing: { skills: { related: { relevanceThreshold: threshold } } },
          }).routing.skills.related,
        ).toEqual({ relevanceThreshold: threshold });
      },
    );

    it.each([NaN, Infinity, -Infinity, "0.8", -0.01, 1.01])(
      "rejects invalid relation relevance threshold %s",
      (threshold) => {
        expect(() =>
          resolveConfig({
            routing: { skills: { related: { relevanceThreshold: threshold } } },
          }),
        ).toThrow();
      },
    );

    it("declares bounded optional relation relevance in the strict public manifest", () => {
      const manifest = JSON.parse(
        readFileSync(
          new URL("../openclaw.plugin.json", import.meta.url),
          "utf8",
        ),
      );
      const related =
        manifest.configSchema.properties.routing.properties.skills.properties
          .related;
      expect(related.additionalProperties).toBe(false);
      expect(related.properties).not.toHaveProperty("enabled");
      expect(related.required ?? []).not.toContain("relevanceThreshold");
      expect(related.properties.relevanceThreshold).toMatchObject({
        type: "number",
        minimum: 0,
        maximum: 1,
        default: DEFAULT_RELATION_RELEVANCE_THRESHOLD,
      });
    });

    it("inherits qmd timeout for candidate retrieval unless overridden", () => {
      const inherited = resolveConfig({ qmd: { timeoutMs: 12_000 } });
      expect(inherited.qmd.timeoutMs).toBe(12_000);
      expect(inherited.routing.skills.search.timeoutMs).toBe(12_000);

      const overridden = resolveConfig({
        qmd: { timeoutMs: 12_000 },
        routing: { skills: { search: { timeoutMs: 250 } } },
      });
      expect(overridden.routing.skills.search.timeoutMs).toBe(250);
    });

    it("accepts valid partial candidate routing configuration", () => {
      const policy = resolveConfig({
        routing: {
          skills: {
            search: { minCandidateScore: 0.7, timeoutMs: 250 },
            nameMatch: {
              maxEditDistance: 1,
              minJaccardScore: 0.75,
              genericTokens: ["Code", "code", "  Review  "],
            },
            maxInjectedSkills: 3,
          },
        },
      }).routing.skills;

      expect(policy).toEqual({
        related: { relevanceThreshold: 0.8 },
        search: { minCandidateScore: 0.7, timeoutMs: 250 },
        nameMatch: {
          maxEditDistance: 1,
          minJaccardScore: 0.75,
          genericTokens: ["code", "review"],
        },
        relevanceThreshold: 0.6,
        maxInjectedSkills: 3,
      });
    });

    it("accepts the manifest skill injection maximum and rejects values above it", () => {
      expect(
        resolveConfig({
          routing: { skills: { maxInjectedSkills: 20 } },
        }).routing.skills.maxInjectedSkills,
      ).toBe(20);
      expect(() =>
        resolveConfig({
          routing: { skills: { maxInjectedSkills: 21 } },
        }),
      ).toThrow();
    });

    it("rejects invalid candidate policy boundaries and cross-field values", () => {
      for (const skillCandidates of [
        { search: { timeoutMs: 99 } },
        { nameMatch: { maxEditDistance: 3 } },
        { maxInjectedSkills: 21 },
        { relevanceThreshold: 1.5 },
      ]) {
        expect(() => resolveConfig({ routing: { skillCandidates } })).toThrow();
      }
    });
  });

  describe("contextWindow partial overrides", () => {
    it("should support missing nested config and partial overrides", () => {
      const emptyNested = resolveConfig({
        routing: { contextWindow: {} },
      });
      expect(emptyNested.routing.contextWindow.user.turns).toBe(
        DEFAULT_RECENT_USER_TURNS,
      );
      expect(emptyNested.routing.contextWindow.assistant.turns).toBe(
        DEFAULT_RECENT_ASSISTANT_TURNS,
      );

      const partial = resolveConfig({
        routing: {
          contextWindow: { user: { turns: 7 } },
        },
      } as never);
      expect(partial.routing.contextWindow.user.turns).toBe(7);
      expect(partial.routing.contextWindow.user.chars).toBe(
        DEFAULT_RECENT_USER_CHARS,
      );
      expect(partial.routing.contextWindow.assistant.turns).toBe(
        DEFAULT_RECENT_ASSISTANT_TURNS,
      );
    });
  });

  describe("removed routing model fields", () => {
    it("does not expose removed model or modelFallback on routing config", () => {
      const withModel = resolveConfig({
        routing: { model: "gpt-4", modelFallback: "gpt-3.5" },
      });
      expect(withModel.routing).not.toHaveProperty("model");
      expect(withModel.routing).not.toHaveProperty("modelFallback");

      const withoutModel = resolveConfig({});
      expect(withoutModel.routing).not.toHaveProperty("model");
      expect(withoutModel.routing).not.toHaveProperty("modelFallback");
    });
  });
});

describe("clampInt", () => {
  it("should return fallback for undefined", () => {
    expect(clampInt(undefined, 10, 0, 100)).toBe(10);
  });

  it("should return fallback for NaN", () => {
    expect(clampInt(NaN, 10, 0, 100)).toBe(10);
  });

  it("should clamp to minimum", () => {
    expect(clampInt(-10, 50, 0, 100)).toBe(0);
  });

  it("should clamp to maximum", () => {
    expect(clampInt(150, 50, 0, 100)).toBe(100);
  });

  it("should floor decimal values", () => {
    expect(clampInt(50.7, 10, 0, 100)).toBe(50);
    expect(clampInt(50.2, 10, 0, 100)).toBe(50);
  });

  it("should return value when within bounds", () => {
    expect(clampInt(50, 10, 0, 100)).toBe(50);
  });
});
