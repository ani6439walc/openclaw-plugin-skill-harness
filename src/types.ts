import type { TURN_CONTEXT_MODES } from "./plugin-config.js";
export type ThinkLevel =
  "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "adaptive" | "max";

export type ResolvedReviewConfig = {
  enabled: boolean;
  model: string | undefined;
  modelFallback: string | undefined;
  thinking: ThinkLevel;
  timeoutSeconds: number;
  triggers: {
    relationHealthCheck: { everyTurns: number };
  };
};

export type SecretRef = {
  source?: string;
  provider?: string;
  id: string;
};

export type QmdEndpointConfig = {
  baseUrl?: string;
  model?: string;
  apiKey?: string;
};

export type QmdEmbeddingConfig = QmdEndpointConfig & {
  dimension?: number;
};

export type ResolvedRoutingScopeConfig = {
  agents: string[];
  chatTypes: string[];
  allowedChatIds: string[];
  deniedChatIds: string[];
};

export type ResolvedScopeConfig = ResolvedRoutingScopeConfig;

export type ResolvedSkillCandidateSearchConfig = {
  limit: number;
  minCandidateScore: number;
  timeoutMs: number;
};

export type ResolvedSkillNameMatchConfig = {
  maxEditDistance: number;
  minJaccardScore: number;
  genericTokens: string[];
};

export type ResolvedRoutingSkillsConfig = {
  search: ResolvedSkillCandidateSearchConfig;
  rerank: { relevanceThreshold: number; relatedRelevanceThreshold: number };
};

export type ResolvedSkillCandidatesConfig = ResolvedRoutingSkillsConfig;

export type RoutingLlmResult = {
  relationDecisions?: import("./skills/related.js").RelationDecision[];
  skills: string[];
  confidence: number;
  reason: string;
};

export type SkillRerankerResult = RoutingLlmResult;

export type ContextWindow = {
  user: { turns: number; chars: number };
  assistant: { turns: number; chars: number };
};

export interface ResolvedRoutingDecisionConfig {
  enabled: boolean;
  threshold: number;
  timeoutMs: number;
  minChars: number;
}

export type TurnContextMode = (typeof TURN_CONTEXT_MODES)[number];

export type ResolvedRoutingConfig = {
  turnContextMode: TurnContextMode;
  minTriggerChars: number;
  decision: ResolvedRoutingDecisionConfig;
  scope: ResolvedRoutingScopeConfig;
  skills: ResolvedRoutingSkillsConfig;
  timeoutMs: number;
  queryMode: "message" | "recent" | "full";
  contextWindow: ContextWindow;
};

export type ResolvedSkillSearchConfig = {
  collectionWeights: {
    nameMatch: number;
    meta: number;
    body: number;
    references: number;
  };
  nameMatch: ResolvedSkillNameMatchConfig;
};

export type ResolvedWorkingSetConfig = {
  defaults: string[];
  agents: Record<string, string[]>;
};

export type ResolvedSkillsConfig = {
  workingSet: ResolvedWorkingSetConfig;
  includeWorkspaceSkills: boolean;
  includeWorkshopSkills: boolean;
  suppressNativeSkillPrompt: boolean;
  suppressNativeExtraDirs: boolean;
  sharedRoots: string[];
  search: ResolvedSkillSearchConfig;
};

export type ResolvedQmdConfig = {
  embeddingCacheDir?: string;
  timeoutMs: number;
  indexRefreshIntervalSeconds: number;
  embedding: Required<
    Pick<QmdEmbeddingConfig, "baseUrl" | "model" | "dimension">
  > &
    Omit<QmdEmbeddingConfig, "baseUrl" | "model" | "dimension">;
  expansion: Required<Pick<QmdEndpointConfig, "baseUrl" | "model">> &
    Omit<QmdEndpointConfig, "baseUrl" | "model">;
  jev?: QmdEndpointConfig;
};

export type ResolvedSkillHarnessPluginConfig = {
  qmd: ResolvedQmdConfig;
  decisionModel?: QmdEndpointConfig;
  skills: ResolvedSkillsConfig;
  routing: ResolvedRoutingConfig;
  review: ResolvedReviewConfig;
};

export type AvailableSkill = {
  name: string;
  location: string;
  description: string;
};

export type RecentTurn = {
  role: string;
  text: string;
};
