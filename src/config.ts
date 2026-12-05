import { TURN_CONTEXT_MODES } from "./plugin-config.js";
import path from "node:path";
import { z } from "zod";
import {
  DEFAULT_QUERY_MODE,
  DEFAULT_RELATION_RELEVANCE_THRESHOLD,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_RECENT_USER_TURNS,
  DEFAULT_RECENT_ASSISTANT_TURNS,
  DEFAULT_RECENT_USER_CHARS,
  DEFAULT_RECENT_ASSISTANT_CHARS,
} from "./constants.js";
import { roundToDecimals } from "./normalize.js";
import type {
  ContextWindow,
  QmdEndpointConfig,
  ResolvedQmdConfig,
  ResolvedReviewConfig,
  ResolvedRoutingConfig,
  ResolvedRoutingDecisionConfig,
  ResolvedRoutingScopeConfig,
  ResolvedRoutingSkillsConfig,
  ResolvedScopeConfig,
  ResolvedSkillHarnessPluginConfig,
  ResolvedSkillSearchConfig,
  ResolvedSkillsConfig,
  ResolvedWorkingSetConfig,
} from "./types.js";
import type { OpenClawConfig } from "../api.js";
import {
  normalizeTypeSafeBaseUrl,
  resolveQmdEndpoint,
} from "./qmd/provider-resolver.js";
import { canonicalIdentity } from "./normalize.js";

export function clampInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || Number.isNaN(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

const DEFAULT_CONTEXT_WINDOW: ContextWindow = {
  user: {
    turns: DEFAULT_RECENT_USER_TURNS,
    chars: DEFAULT_RECENT_USER_CHARS,
  },
  assistant: {
    turns: DEFAULT_RECENT_ASSISTANT_TURNS,
    chars: DEFAULT_RECENT_ASSISTANT_CHARS,
  },
};

const DEFAULT_ROUTING_SCOPE: ResolvedRoutingScopeConfig = {
  agents: ["main"],
  chatTypes: ["direct"],
  allowedChatIds: [],
  deniedChatIds: [],
};
const DEFAULT_SCOPE: ResolvedScopeConfig = DEFAULT_ROUTING_SCOPE;

const DEFAULT_QMD_TIMEOUT_MS = 15_000;

const DEFAULT_ROUTING_SKILL_SEARCH = { limit: 8, minCandidateScore: 0.6 };

const DEFAULT_ROUTING_SKILL_RERANK: ResolvedRoutingSkillsConfig["rerank"] = {
  relevanceThreshold: 0.6,
  relatedRelevanceThreshold: DEFAULT_RELATION_RELEVANCE_THRESHOLD,
};

const DEFAULT_DECISION: ResolvedRoutingDecisionConfig = {
  enabled: false,
  threshold: 0.5,
  timeoutMs: 1_500,
  minChars: 2,
};

const DEFAULT_ROUTING: ResolvedRoutingConfig = {
  turnContextMode: "hook",
  minTriggerChars: 5,
  decision: DEFAULT_DECISION,
  scope: DEFAULT_ROUTING_SCOPE,
  skills: {
    search: {
      ...DEFAULT_ROUTING_SKILL_SEARCH,
      timeoutMs: DEFAULT_QMD_TIMEOUT_MS,
    },
    rerank: DEFAULT_ROUTING_SKILL_RERANK,
  },
  timeoutMs: DEFAULT_TIMEOUT_MS,
  queryMode: DEFAULT_QUERY_MODE,
  contextWindow: DEFAULT_CONTEXT_WINDOW,
};

export const DEFAULT_SKILL_SEARCH: ResolvedSkillSearchConfig = {
  collectionWeights: { nameMatch: 4, meta: 3, body: 2, references: 1 },
  nameMatch: {
    maxEditDistance: 2,
    minJaccardScore: 0.5,
    genericTokens: [],
  },
};

const DEFAULT_WORKING_SET: ResolvedWorkingSetConfig = {
  defaults: [],
  agents: {},
};

const DEFAULT_SKILLS: ResolvedSkillsConfig = {
  workingSet: DEFAULT_WORKING_SET,
  includeWorkspaceSkills: true,
  includeWorkshopSkills: true,
  suppressNativeSkillPrompt: true,
  suppressNativeExtraDirs: true,
  sharedRoots: [],
  search: DEFAULT_SKILL_SEARCH,
};

const DEFAULT_QMD: ResolvedQmdConfig = {
  timeoutMs: DEFAULT_QMD_TIMEOUT_MS,
  indexRefreshIntervalSeconds: 300,
  embedding: { baseUrl: "", model: "", dimension: 1536 },
  expansion: { baseUrl: "", model: "" },
};

const DEFAULT_REVIEW = {
  enabled: false,
  model: undefined,
  modelFallback: undefined,
  thinking: "medium",
  timeoutSeconds: 300,
  triggers: {
    relationHealthCheck: { everyTurns: 10 },
  },
} as const;

const DEFAULT_CONFIG: ResolvedSkillHarnessPluginConfig = {
  qmd: DEFAULT_QMD,
  skills: DEFAULT_SKILLS,
  routing: DEFAULT_ROUTING,
  review: DEFAULT_REVIEW,
};

const StringListSchema = z
  .union([
    z.string().transform((value) => {
      const trimmed = value.trim();
      return trimmed ? [trimmed] : [];
    }),
    z.array(z.unknown()).transform((values) =>
      values
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ])
  .catch([]);

const WorkingSetStringListSchema = z
  .array(z.string())
  .transform((values) => [
    ...new Set(values.map(canonicalIdentity).filter(Boolean)),
  ]);

const stringListWithDefault = (fallback: string[]) =>
  StringListSchema.transform((values) =>
    values.length > 0 ? values : [...fallback],
  );

const boundedInt = (fallback: number, min: number, max: number) =>
  z
    .number()
    .catch(fallback)
    .transform((value) => clampInt(value, fallback, min, max));

const ScopeSchema = z
  .object({
    agents: stringListWithDefault(["main"]),
    chatTypes: z
      .union([z.string().transform((val) => [val]), z.array(z.unknown())])
      .catch(["direct"])
      .transform((values: unknown[]) => {
        const filtered = values
          .filter((v): v is string => typeof v === "string")
          .map((v) => v.trim())
          .filter((v): v is "direct" | "group" | "channel" | "explicit" =>
            ["direct", "group", "channel", "explicit"].includes(v),
          );
        return filtered.length > 0 ? filtered : ["direct"];
      }),
    allowedChatIds: StringListSchema,
    deniedChatIds: StringListSchema,
  })
  .catch(DEFAULT_SCOPE);

const UserContextWindowSchema = z
  .object({
    turns: boundedInt(DEFAULT_RECENT_USER_TURNS, 0, 20),
    chars: boundedInt(DEFAULT_RECENT_USER_CHARS, 40, 2000),
  })
  .catch(DEFAULT_CONTEXT_WINDOW.user);

const AssistantContextWindowSchema = z
  .object({
    turns: boundedInt(DEFAULT_RECENT_ASSISTANT_TURNS, 0, 10),
    chars: boundedInt(DEFAULT_RECENT_ASSISTANT_CHARS, 40, 2000),
  })
  .catch(DEFAULT_CONTEXT_WINDOW.assistant);

const ContextWindowSchema = z
  .object({
    user: UserContextWindowSchema,
    assistant: AssistantContextWindowSchema,
  })
  .catch(DEFAULT_CONTEXT_WINDOW);

const ThinkLevelSchema = z
  .enum(["off", "minimal", "low", "medium", "high", "xhigh", "adaptive", "max"])
  .catch("medium");

const GenericTokensSchema = z
  .array(z.string())
  .optional()
  .default([])
  .transform((tokens) => [
    ...new Set(
      tokens.map((token) => token.trim().toLowerCase()).filter(Boolean),
    ),
  ]);

const RoutingSkillSearchSchema = z
  .object({
    limit: z
      .number()
      .int()
      .min(0)
      .max(20)
      .default(DEFAULT_ROUTING_SKILL_SEARCH.limit),
    minCandidateScore: z
      .number()
      .min(0)
      .max(1)
      .default(DEFAULT_ROUTING_SKILL_SEARCH.minCandidateScore),
    timeoutMs: z.number().int().min(100).max(60_000).optional(),
  })
  .strict()
  .default(DEFAULT_ROUTING_SKILL_SEARCH);

const SkillNameMatchSchema = z
  .object({
    maxEditDistance: z
      .number()
      .int()
      .min(0)
      .max(2)
      .default(DEFAULT_SKILL_SEARCH.nameMatch.maxEditDistance),
    minJaccardScore: z
      .number()
      .min(0)
      .max(1)
      .default(DEFAULT_SKILL_SEARCH.nameMatch.minJaccardScore),
    genericTokens: GenericTokensSchema,
  })
  .strict()
  .default(DEFAULT_SKILL_SEARCH.nameMatch);

const RoutingSkillsSchema = z
  .object({
    search: RoutingSkillSearchSchema,
    rerank: z
      .object({
        relevanceThreshold: z
          .number()
          .min(0)
          .max(1)
          .default(DEFAULT_ROUTING_SKILL_RERANK.relevanceThreshold),
        relatedRelevanceThreshold: z
          .number()
          .min(0)
          .max(1)
          .default(DEFAULT_ROUTING_SKILL_RERANK.relatedRelevanceThreshold),
      })
      .strict()
      .default(DEFAULT_ROUTING_SKILL_RERANK),
  })
  .strict()
  .prefault({});

const RoutingDecisionSchema = z
  .object({
    enabled: z.boolean().catch(DEFAULT_DECISION.enabled),
    threshold: z.number().min(0).max(1).catch(DEFAULT_DECISION.threshold),
    timeoutMs: z
      .number()
      .int()
      .min(100)
      .max(30_000)
      .catch(DEFAULT_DECISION.timeoutMs),
    minChars: z.number().int().min(1).catch(DEFAULT_DECISION.minChars),
  })
  .strict()
  .default(DEFAULT_DECISION);

const RoutingSchema = z
  .object({
    turnContextMode: z
      .enum(TURN_CONTEXT_MODES)
      .default(DEFAULT_ROUTING.turnContextMode),
    minTriggerChars: z.number().int().min(1).catch(5),
    decision: RoutingDecisionSchema,
    scope: ScopeSchema.optional().default(DEFAULT_ROUTING_SCOPE),
    skills: RoutingSkillsSchema,
    timeoutMs: boundedInt(DEFAULT_TIMEOUT_MS, 1_000, 60_000),
    queryMode: z.enum(["message", "recent", "full"]).catch(DEFAULT_QUERY_MODE),
    contextWindow: ContextWindowSchema,
  })
  .strict();

function resolveRoutingConfig(
  raw: unknown,
  qmdTimeoutMs: number,
): ResolvedRoutingConfig {
  const hasRouting =
    raw && typeof raw === "object" && !Array.isArray(raw) && "routing" in raw;
  const rawRouting = hasRouting
    ? (raw as Record<string, unknown>).routing
    : undefined;
  if (
    rawRouting === null ||
    (rawRouting !== undefined &&
      (typeof rawRouting !== "object" || Array.isArray(rawRouting)))
  ) {
    RoutingSchema.parse(rawRouting);
  }
  const routingInput =
    rawRouting && typeof rawRouting === "object" && !Array.isArray(rawRouting)
      ? { ...(rawRouting as Record<string, unknown>) }
      : {};
  if (
    routingInput.skills === undefined &&
    routingInput.skillCandidates !== undefined
  ) {
    const sc = { ...(routingInput.skillCandidates as Record<string, unknown>) };
    delete sc.enabled;
    routingInput.skills = sc;
    delete routingInput.skillCandidates;
  } else if (
    routingInput.skills !== undefined &&
    typeof routingInput.skills === "object"
  ) {
    delete (routingInput.skills as Record<string, unknown>).enabled;
  }
  delete routingInput.intents;
  delete routingInput.thresholds;
  delete routingInput.model;
  delete routingInput.modelFallback;
  delete routingInput.thinking;
  if (
    routingInput.classifier !== undefined &&
    typeof routingInput.classifier === "object"
  ) {
    const c = routingInput.classifier as Record<string, unknown>;
    if (routingInput.timeoutMs === undefined && c.timeoutMs !== undefined)
      routingInput.timeoutMs = c.timeoutMs;
    if (routingInput.queryMode === undefined && c.queryMode !== undefined)
      routingInput.queryMode = c.queryMode;
    if (
      routingInput.contextWindow === undefined &&
      c.contextWindow !== undefined
    )
      routingInput.contextWindow = c.contextWindow;
    delete routingInput.classifier;
  }
  const resolved = RoutingSchema.parse(routingInput);
  const out: ResolvedRoutingConfig = {
    ...resolved,
    skills: {
      ...resolved.skills,
      search: {
        ...resolved.skills.search,
        timeoutMs:
          resolved.skills.search.timeoutMs === undefined
            ? qmdTimeoutMs
            : resolved.skills.search.timeoutMs,
      },
    },
  };
  Object.defineProperty(out, "skillCandidates", {
    get() {
      return this.skills;
    },
    enumerable: false,
    configurable: true,
  });
  return out;
}

const SkillSearchSchema = z
  .object({
    collectionWeights: z
      .object({
        nameMatch: z
          .number()
          .positive()
          .default(DEFAULT_SKILL_SEARCH.collectionWeights.nameMatch),
        meta: z
          .number()
          .positive()
          .default(DEFAULT_SKILL_SEARCH.collectionWeights.meta),
        body: z
          .number()
          .positive()
          .default(DEFAULT_SKILL_SEARCH.collectionWeights.body),
        references: z
          .number()
          .positive()
          .default(DEFAULT_SKILL_SEARCH.collectionWeights.references),
      })
      .strict()
      .default(DEFAULT_SKILL_SEARCH.collectionWeights),
    nameMatch: SkillNameMatchSchema,
  })
  .strict()
  .default(DEFAULT_SKILL_SEARCH);

const SharedSkillRootsSchema = z
  .array(z.string())
  .optional()
  .default([])
  .transform((roots, context) => {
    const seen = new Set<string>();
    const normalizedRoots: string[] = [];
    for (const [index, root] of roots.entries()) {
      const normalized = root.trim();
      if (!normalized || !path.isAbsolute(normalized)) {
        context.addIssue({
          code: "custom",
          path: [index],
          message:
            "skills.sharedRoots entries must be non-empty absolute paths",
        });
        continue;
      }
      const resolved = path.resolve(normalized);
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      normalizedRoots.push(resolved);
    }
    return normalizedRoots;
  });

const WorkingSetAgentsSchema = z
  .record(z.string(), WorkingSetStringListSchema)
  .transform((agents, context) => {
    const canonicalAgents = new Map<string, string[]>();
    for (const [agentId, skillNames] of Object.entries(agents)) {
      const canonicalAgentId = canonicalIdentity(agentId);
      if (!canonicalAgentId) {
        context.addIssue({
          code: "custom",
          path: [agentId],
          message: "workingSet agent IDs must not be empty",
        });
        continue;
      }
      if (canonicalAgents.has(canonicalAgentId)) {
        context.addIssue({
          code: "custom",
          path: [agentId],
          message: `workingSet agent ID collides with ${canonicalAgentId}`,
        });
        continue;
      }
      canonicalAgents.set(canonicalAgentId, skillNames);
    }
    return Object.fromEntries(canonicalAgents);
  });

const WorkingSetSchema = z
  .object({
    defaults: WorkingSetStringListSchema.optional().default([]),
    agents: WorkingSetAgentsSchema.optional().default({}),
  })
  .strict()
  .transform((value): ResolvedWorkingSetConfig => ({
    defaults: value.defaults,
    agents: Object.fromEntries(
      Object.entries(value.agents).map(([agentId, skillNames]) => [
        agentId,
        [...new Set([...skillNames, ...value.defaults])],
      ]),
    ),
  }))
  .default(DEFAULT_WORKING_SET);

const SkillsSchema = z
  .object({
    workingSet: WorkingSetSchema.optional().default(DEFAULT_WORKING_SET),
    includeWorkspaceSkills: z.boolean().optional().default(true),
    includeWorkshopSkills: z.boolean().optional().default(true),
    suppressNativeSkillPrompt: z.boolean().optional().default(true),
    suppressNativeExtraDirs: z.boolean().optional().default(true),
    sharedRoots: SharedSkillRootsSchema,
    search: SkillSearchSchema.optional().default(DEFAULT_SKILL_SEARCH),
  })
  .strict()
  .default(DEFAULT_SKILLS);

function resolveSkillsConfig(raw: unknown): ResolvedSkillsConfig {
  const skills =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>).skills
      : undefined;
  return SkillsSchema.parse(skills === undefined ? {} : skills);
}

const ReviewSchema = z
  .object({
    enabled: z.boolean().catch(false),
    model: z.string().optional().catch(undefined),
    modelFallback: z.string().optional().catch(undefined),
    thinking: ThinkLevelSchema,
    timeoutSeconds: boundedInt(300, 60, 1_800),
    triggers: z
      .object({
        relationHealthCheck: z
          .object({
            everyTurns: boundedInt(10, 1, 1_000),
          })
          .strict()
          .optional()
          .default(DEFAULT_REVIEW.triggers.relationHealthCheck),
      })
      .strict()
      .optional()
      .default(DEFAULT_REVIEW.triggers),
  })
  .transform((val): ResolvedReviewConfig => ({
    enabled: val.enabled,
    model: val.model ?? undefined,
    modelFallback: val.modelFallback ?? undefined,
    thinking: val.thinking,
    timeoutSeconds: val.timeoutSeconds,
    triggers: val.triggers,
  }))
  .default(DEFAULT_REVIEW);

const SecretRefSchema = z.object({
  source: z.string().optional(),
  provider: z.string().optional(),
  id: z.string().min(1),
});

const EndpointApiKeySchema = z
  .union([z.string().trim(), SecretRefSchema])
  .optional()
  .catch(undefined);

const QmdEndpointObjectSchema = z.object({
  baseUrl: z.string().trim().catch(""),
  model: z.string().trim().catch(""),
  apiKey: EndpointApiKeySchema,
});
const QmdEndpointSchema = QmdEndpointObjectSchema.catch({
  baseUrl: "",
  model: "",
});
const QmdEmbeddingSchema = QmdEndpointObjectSchema.extend({
  dimension: z.number().int().positive().default(1536).catch(1536),
}).catch({ baseUrl: "", model: "", dimension: 1536 });

const OptionalModelEndpointSchema = z
  .object({
    baseUrl: z.string().trim().optional(),
    model: z.string().trim().min(1),
    apiKey: z.union([z.string().trim(), SecretRefSchema]).optional(),
  })
  .strict()
  .optional();

const QmdSchema = z
  .object({
    embeddingCacheDir: z.string().trim().min(1).optional().catch(undefined),
    timeoutMs: z.number().optional().catch(undefined),
    indexRefreshIntervalSeconds: boundedInt(300, 0, 86_400),
    embedding: QmdEmbeddingSchema,
    expansion: QmdEndpointSchema,
  })
  .catch(DEFAULT_QMD);

const SkillHarnessConfigSchema = z
  .object({
    qmd: QmdSchema,
    skills: z.unknown().optional(),
    routing: z.unknown().optional(),
  })
  .catch({
    qmd: DEFAULT_QMD,
    skills: DEFAULT_SKILLS,
    routing: DEFAULT_ROUTING,
  });

export function resolveConfig(
  raw: unknown,
  options?: { openClawConfig?: OpenClawConfig; env?: NodeJS.ProcessEnv },
): ResolvedSkillHarnessPluginConfig {
  const resolved = SkillHarnessConfigSchema.parse(raw);
  const resolvedSkills = resolveSkillsConfig(raw);

  const resolvedEmbedding = resolveQmdEndpoint(resolved.qmd.embedding, {
    ...options,
    defaultDimension: 1536,
  });
  const resolvedExpansion = resolveQmdEndpoint(resolved.qmd.expansion, options);

  // Validate present endpoint objects outside the permissive compatibility schema.
  // Invalid live settings must fail open at the caller, never create empty clients.
  const rawConfig =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : undefined;
  const rawQmd =
    rawConfig?.qmd &&
    typeof rawConfig.qmd === "object" &&
    !Array.isArray(rawConfig.qmd)
      ? (rawConfig.qmd as Record<string, unknown>)
      : undefined;
  const resolveModelEndpoint = (
    input: unknown,
  ): QmdEndpointConfig | undefined => {
    const endpoint = OptionalModelEndpointSchema.parse(input);
    if (!endpoint) return undefined;
    const resolvedEndpoint = resolveQmdEndpoint(endpoint, options);
    if (!resolvedEndpoint.model) throw new Error("invalid-model-endpoint");
    return {
      ...resolvedEndpoint,
      baseUrl:
        normalizeTypeSafeBaseUrl(resolvedEndpoint.baseUrl) ||
        resolvedEndpoint.baseUrl,
    };
  };
  const qmdJev = resolveModelEndpoint(rawQmd?.jev);
  const decisionModel = resolveModelEndpoint(rawConfig?.decisionModel);

  const timeoutMs = clampInt(
    resolved.qmd.timeoutMs,
    DEFAULT_QMD.timeoutMs,
    1_000,
    60_000,
  );
  const resolvedRouting = resolveRoutingConfig(raw, timeoutMs);

  return {
    qmd: {
      ...(resolved.qmd.embeddingCacheDir
        ? { embeddingCacheDir: resolved.qmd.embeddingCacheDir }
        : {}),
      timeoutMs,
      indexRefreshIntervalSeconds: clampInt(
        resolved.qmd.indexRefreshIntervalSeconds,
        300,
        0,
        86_400,
      ),
      embedding: {
        ...resolved.qmd.embedding,
        ...resolvedEmbedding,
        dimension:
          resolvedEmbedding.dimension ??
          resolved.qmd.embedding.dimension ??
          1536,
      },
      expansion: {
        ...resolved.qmd.expansion,
        ...resolvedExpansion,
      },
      ...(qmdJev ? { jev: qmdJev } : {}),
    },
    ...(decisionModel ? { decisionModel } : {}),
    skills: resolvedSkills,
    routing: resolvedRouting,
    review: ReviewSchema.parse(rawConfig?.review),
  };
}
