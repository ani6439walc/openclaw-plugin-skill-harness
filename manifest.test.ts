import fs from "node:fs";
import { resolveConfig } from "./src/config.js";
import { describe, expect, it } from "vitest";
import { createJsonSchemaValidatorProvider } from "openclaw/plugin-sdk/json-schema-validator";

const manifest = JSON.parse(
  fs.readFileSync(new URL("./openclaw.plugin.json", import.meta.url), "utf-8"),
);
const packageJson = JSON.parse(
  fs.readFileSync(new URL("./package.json", import.meta.url), "utf-8"),
);

describe("skill-harness manifest", () => {
  it("declares skill tools without legacy command surfaces", () => {
    expect(manifest.contracts?.tools).toEqual([
      "skill_list",
      "skill_search",
      "skill_view",
    ]);
    expect(manifest).not.toHaveProperty("commandAliases");
  });

  it("keeps Prettier out of runtime dependencies", () => {
    expect(packageJson.dependencies).not.toHaveProperty("prettier");
    expect(packageJson.devDependencies).toHaveProperty("prettier");
  });

  it("matches the runtime contextWindow schema", () => {
    const properties = manifest.configSchema.properties.routing.properties;
    expect(manifest.configSchema.properties).not.toHaveProperty(
      "contextWindow",
    );
    expect(properties).not.toHaveProperty("recentUserTurns");
    expect(properties).not.toHaveProperty("recentAssistantTurns");
    expect(properties).not.toHaveProperty("recentUserChars");
    expect(properties).not.toHaveProperty("recentAssistantChars");
    expect(properties.contextWindow).toEqual({
      type: "object",
      description: "Turn and character limits for recent conversation context.",
      additionalProperties: false,
      properties: {
        user: {
          type: "object",
          additionalProperties: false,
          properties: {
            turns: { type: "integer", minimum: 0, maximum: 20, default: 5 },
            chars: {
              type: "integer",
              minimum: 40,
              maximum: 2000,
              default: 1000,
            },
          },
        },
        assistant: {
          type: "object",
          additionalProperties: false,
          properties: {
            turns: { type: "integer", minimum: 0, maximum: 10, default: 5 },
            chars: {
              type: "integer",
              minimum: 40,
              maximum: 2000,
              default: 1000,
            },
          },
        },
      },
      default: {},
    });
  });

  it("keeps timeoutMs aligned with the runtime schema", () => {
    const timeoutMs =
      manifest.configSchema.properties.routing.properties.timeoutMs;
    expect(timeoutMs).toMatchObject({
      minimum: 1_000,
      maximum: 60_000,
      default: 5_000,
    });
  });

  it("validates embedded turn context modes in both plugin config schemas", () => {
    const schema = manifest.configSchema.properties.routing;
    const validator = createJsonSchemaValidatorProvider({
      dialect: "draft7",
      formats: new Map(),
    }).getValidator(schema);
    expect(schema.properties.turnContextMode.default).toBe("hook");
    expect(resolveConfig({ routing: {} }).routing.turnContextMode).toBe("hook");
    for (const turnContextMode of ["hook", "context-engine", "auto"]) {
      expect(validator.check({ turnContextMode })).toBe(true);
      expect(
        resolveConfig({ routing: { turnContextMode } }).routing.turnContextMode,
      ).toBe(turnContextMode);
    }
    for (const turnContextMode of ["invalid", null, false, 42]) {
      expect(validator.check({ turnContextMode })).toBe(false);
      expect(() => resolveConfig({ routing: { turnContextMode } })).toThrow();
    }
  });

  it("validates an optional, strict routing decision gate", () => {
    const routing = manifest.configSchema.properties.routing;
    const decisionSchema = routing.properties.decision;
    expect(decisionSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      properties: {
        enabled: { type: "boolean", default: false },
        threshold: { type: "number", minimum: 0, maximum: 1, default: 0.5 },
        timeoutMs: {
          type: "integer",
          minimum: 100,
          maximum: 30_000,
          default: 1_500,
        },
        minChars: { type: "integer", minimum: 1, default: 2 },
      },
    });
    for (const field of Object.values(decisionSchema.properties))
      expect(field).toHaveProperty("description", expect.any(String));
    const validator = createJsonSchemaValidatorProvider({
      dialect: "draft7",
      formats: new Map(),
    }).getValidator(routing);
    for (const config of [
      {},
      { decision: {} },
      {
        decision: {
          enabled: true,
          threshold: 1,
          timeoutMs: 30_000,
          minChars: 1,
        },
      },
    ]) {
      expect(validator.check(config)).toBe(true);
    }
    expect(validator.check({ decisionGate: { enabled: true } })).toBe(false);
    expect(validator.check({ decision: {}, decisionGate: {} })).toBe(false);
    expect(decisionSchema.properties).not.toHaveProperty("contextTurns");
    expect(validator.check({ decision: { contextTurns: 2 } })).toBe(false);
    for (const decision of [
      null,
      { enabled: "true" },
      { threshold: -0.01 },
      { threshold: 1.01 },
      { timeoutMs: 99 },
      { timeoutMs: 30_001 },
      { timeoutMs: 1500.5 },
      { minChars: 0 },
      { minChars: 1.5 },
      { unknown: true },
    ]) {
      expect(validator.check({ decision })).toBe(false);
    }
  });

  it("does not expose routing model fields and does not apply null defaults to review models", () => {
    const properties = manifest.configSchema.properties;
    const routingProps = properties.routing.properties;
    expect(routingProps).not.toHaveProperty("model");
    expect(routingProps).not.toHaveProperty("modelFallback");
    expect(routingProps).not.toHaveProperty("thinking");
    for (const model of [
      properties.review.properties.model,
      properties.review.properties.modelFallback,
    ]) {
      expect(model.type).toBe("string");
      expect(model).not.toHaveProperty("default");
    }
  });

  it("does not expose removed curation settings", () => {
    expect(manifest.configSchema.properties).not.toHaveProperty("curation");
  });

  it("exposes only the skill-bearing turn cadence for optional Review", () => {
    const review = manifest.configSchema.properties.review;
    const triggers = review.properties.triggers.properties;
    expect(manifest.configSchema.properties).not.toHaveProperty("evolution");
    expect(review.description).toContain("post-turn");
    expect(review.properties.enabled.default).toBe(false);
    expect(review.properties.model.description).toContain(
      "inherits the top-level model",
    );
    expect(review.properties.modelFallback.description).toContain(
      "Last-resort Review model",
    );
    expect(review.properties.modelFallback.description).toContain(
      "not a runtime retry model",
    );
    expect(review.properties.timeoutSeconds).toMatchObject({
      minimum: 60,
      maximum: 1800,
      default: 300,
    });
    expect(review.properties).not.toHaveProperty("keywordCoverage");
    expect(review.properties.triggers.additionalProperties).toBe(false);
    expect(Object.keys(triggers)).toEqual(["relationHealthCheck"]);
    expect(triggers.relationHealthCheck.additionalProperties).toBe(false);
    expect(Object.keys(triggers.relationHealthCheck.properties)).toEqual([
      "everyTurns",
    ]);
    expect(triggers.relationHealthCheck.properties.everyTurns).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 1000,
      default: 10,
    });
  });

  it("does not expose removed instruction writer or lowEffortRoutingMode settings", () => {
    expect(manifest.configSchema.properties).not.toHaveProperty("instruction");
    expect(manifest.configSchema.properties).not.toHaveProperty(
      "lowEffortRoutingMode",
    );
  });

  it("rejects retired routing sections in the public contract", () => {
    const routing = manifest.configSchema.properties.routing;
    expect(routing.additionalProperties).toBe(false);
    expect(routing.properties).not.toHaveProperty("experiences");
    expect(routing.properties).not.toHaveProperty("intents");
  });

  it("uses the same strict search and routing shapes and bounds as runtime config", () => {
    const routing = manifest.configSchema.properties.routing.properties.skills;
    const shared = manifest.configSchema.properties.skills.properties.search;
    const provider = createJsonSchemaValidatorProvider({
      dialect: "draft7",
      formats: new Map(),
    });
    const routingValidator = provider.getValidator(routing);
    const searchValidator = provider.getValidator(shared);
    const defaults = resolveConfig({});
    for (const [schema, values] of [
      [routing.properties.search, defaults.routing.skills.search],
      [routing.properties.rerank, defaults.routing.skills.rerank],
      [
        shared.properties.collectionWeights,
        defaults.skills.search.collectionWeights,
      ],
      [shared.properties.nameMatch, defaults.skills.search.nameMatch],
    ] as const) {
      expect(schema.additionalProperties).toBe(false);
      for (const [key, value] of Object.entries(values)) {
        if (key === "timeoutMs")
          expect(schema.properties[key].default).toBeUndefined();
        else expect(schema.properties[key].default).toEqual(value);
      }
    }
    expect(routingValidator.check(defaults.routing.skills)).toBe(true);
    expect(searchValidator.check(defaults.skills.search)).toBe(true);
    for (const config of [
      { maxInjectedSkills: 8 },
      { nameMatch: {} },
      { relevanceThreshold: 0.6 },
      { related: {} },
      { search: { maxCandidates: 40 } },
      { search: { limit: 21 } },
      { search: { limit: 1.5 } },
      { rerank: { relevanceThreshold: -0.1 } },
      { rerank: { relatedRelevanceThreshold: 1.1 } },
    ])
      expect(routingValidator.check(config)).toBe(false);

    expect(
      searchValidator.check({
        collectionWeights: { nameMatch: 1.5 },
        nameMatch: {
          maxEditDistance: 0,
          minJaccardScore: 1,
          genericTokens: ["ani"],
        },
      }),
    ).toBe(true);
    for (const config of [
      { collectionWeights: { nameMatch: 0 } },
      { collectionWeights: { nameMatch: -1 } },
      { nameMatchWeight: 4 },
      { nameMatch: { maxEditDistance: 3 } },
      { nameMatch: { minJaccardScore: 1.1 } },
    ])
      expect(searchValidator.check(config)).toBe(false);
  });

  it("declares collectionWeights supporting positive floating-point numbers", () => {
    const weights =
      manifest.configSchema.properties.skills.properties.search.properties
        .collectionWeights.properties;
    expect(weights.nameMatch).toMatchObject({
      type: "number",
      exclusiveMinimum: 0,
      default: 4,
    });
    expect(weights.meta).toMatchObject({
      type: "number",
      exclusiveMinimum: 0,
      default: 3,
      description: expect.any(String),
    });
    expect(weights.body).toMatchObject({
      type: "number",
      exclusiveMinimum: 0,
      default: 2,
      description: expect.any(String),
    });
    expect(weights.references).toMatchObject({
      type: "number",
      exclusiveMinimum: 0,
      default: 1,
      description: expect.any(String),
    });
  });

  it("exposes independent optional model endpoints and rejects retired root jev", () => {
    expect(manifest.configSchema.required).toEqual(["qmd"]);
    expect(manifest.configSchema.additionalProperties).toBe(false);
    expect(manifest.configSchema.properties).not.toHaveProperty("jev");
    for (const endpoint of [
      manifest.configSchema.properties.decisionModel,
      manifest.configSchema.properties.qmd.properties.jev,
    ]) {
      expect(endpoint.type).toBe("object");
      expect(endpoint.required).toEqual(["model"]);
      expect(endpoint.additionalProperties).toBe(false);
      expect(endpoint.properties.model).toMatchObject({
        type: "string",
        minLength: 1,
        pattern: "\\S",
      });
      expect(Object.keys(endpoint.properties)).toEqual([
        "baseUrl",
        "model",
        "apiKey",
      ]);
    }
  });
});
