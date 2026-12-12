import {
  createHookHandlers,
  emitHostAgentEvent,
  type IntentCatalogEntry,
} from "./handlers.test-helper.js";
import { afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OpenClawPluginApi } from "../api.js";
import { resolveConfig } from "../config.js";

import { emitAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";
import { TurnAssociationRegistry } from "./turn-associations.js";

const bundledFixtureRoots: string[] = [];

export function createBundledSkillFixture(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hook-bundled-skill-"));
  bundledFixtureRoots.push(root);
  writeSkill(
    root,
    "skill-harness",
    "Fixture for routing and working-set tests.",
  );
  return root;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of bundledFixtureRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const intent = {
  id: "social-casual",
  definition: {
    triggers: ["chat"],
    examples: ["hi"],
    keywords: ["hi", "謝謝"],
    guidance: "Reply warmly.",
  },
};
const versionControlIntent = {
  id: "version-control",
  definition: {
    triggers: ["git"],
    examples: ["commit this"],
    keywords: ["commit"],
    guidance: "Use git carefully.",
  },
};

export function writeSkill(
  root: string,
  name: string,
  description: string,
  relatedSkills: Record<string, string> = {},
): void {
  const dir = path.join(root, name);
  const relatedSkillsFrontmatter = Object.entries(relatedSkills).length
    ? `metadata:\n  related-skills:\n${Object.entries(relatedSkills)
        .map(([relatedName, reason]) => `    ${relatedName}: ${reason}`)
        .join("\n")}\n`
    : "";
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n${relatedSkillsFrontmatter}---\n\n# ${name}\n`,
  );
}

export function createTopicFlowHarness(params: {
  historicalIntents: unknown[];
  dataRoot?: string;
  configRaw?: Parameters<typeof resolveConfig>[0];
  intents?: IntentCatalogEntry[];
  classifier?: ReturnType<typeof vi.fn>;
  topicChecker?: ReturnType<typeof vi.fn>;
  api?: Partial<OpenClawPluginApi>;
  bundledSkillsDir?: string;
  getWorkingSetSkills?: (agentId: string) => string[] | Promise<string[]>;
  qmdIntentIndex?: {
    searchIntentExamplesAndKeywords: ReturnType<typeof vi.fn>;
    searchTopicKeywords: ReturnType<typeof vi.fn>;
  };
  qmdSkillIndex?: { search: ReturnType<typeof vi.fn> };
  turnAssociations?: TurnAssociationRegistry;
  ensureColdStart?: ReturnType<typeof vi.fn>;
  commitPromptRecommendation?: ReturnType<typeof vi.fn>;
  refreshLiveConfigFromRuntime?: ReturnType<typeof vi.fn>;
}) {
  emitHostAgentEvent.mockReset();
  const intents = params.intents ?? [intent];
  const record = vi.fn();
  const rotate = vi.fn();
  const write = vi.fn();
  const ensureColdStart =
    params.ensureColdStart ??
    vi.fn().mockImplementation(async (params) => ({
      status: "applied" as const,
      curation: {
        topicEpoch: 1,
        revision: 1,
        candidates: params.draftCandidates ?? [],
      },
    }));
  const commitPromptRecommendation =
    params.commitPromptRecommendation ?? vi.fn().mockResolvedValue("applied");
  const currentTurns = new Map<string, { turnKey: string }>();
  const tracker = {
    getCurrentState: vi.fn((sessionId: string) => currentTurns.get(sessionId)),
    getHistoricalIntentRecords: vi
      .fn()
      .mockReturnValue(params.historicalIntents),
    resolveCurrentSessionId: vi.fn().mockReturnValue(undefined),
    preparePromptTurn: vi.fn().mockImplementation(({ sessionId, runId }) => {
      const turnKey = runId ?? "anonymous-turn";
      currentTurns.set(sessionId, { turnKey });
      return Promise.resolve({
        status: "applied",
        identity: { turnKey, reused: false },
      });
    }),
    mergeTurnAndPersist: vi.fn().mockImplementation(({ sessionId, data }) => {
      record(sessionId, { current: data });
      return Promise.resolve("applied");
    }),
    ensureColdStart,
    commitPromptRecommendation,
    listRetainedSessions: vi.fn().mockReturnValue([]),
    rotate,
    record,
    write,
  };
  const catalog = {
    count: intents.length,
    get: vi.fn().mockReturnValue(intents),
  };
  const classifier =
    params.classifier ??
    vi.fn().mockImplementation(async (callParams: any) => ({
      skills: (callParams?.candidateSkills ?? []).map((s: any) =>
        typeof s === "string" ? s : s.name,
      ),
      confidence: 0.9,
      reason: "Matched candidates",
    }));
  const topicChecker = params.topicChecker ?? vi.fn();
  const emitAgentEvent = emitHostAgentEvent;
  const inputConfig =
    (params.configRaw as Record<string, unknown> | undefined) ?? {};
  const rawConfig = inputConfig;
  const defaultQmdIntentIndex = {
    searchKeywords: vi
      .fn()
      .mockImplementation(
        async ({
          query,
          includeRawResults,
        }: {
          query: string;
          includeRawResults?: boolean;
        }) => {
          const normalizedQuery = query.toLowerCase().replace(/\s+/g, "");
          const matched = intents.find((entry) =>
            entry.definition.keywords.some((k: string) => {
              const normalizedK = k.toLowerCase().replace(/\s+/g, "");
              return (
                normalizedQuery === normalizedK ||
                normalizedQuery.includes(normalizedK)
              );
            }),
          );
          const hits = matched
            ? [
                {
                  intentId: matched.id,
                  score: 0.95,
                  collection: "intent-keywords",
                },
              ]
            : [];
          return includeRawResults
            ? {
                hits,
                rawResults: hits.map((hit) => ({
                  filepath: `/snapshot/${hit.collection}/${hit.intentId}-0.md`,
                  score: hit.score,
                })),
              }
            : hits;
        },
      ),
    searchIntentExamplesAndKeywords: vi
      .fn()
      .mockImplementation(
        async ({ includeRawResults }: { includeRawResults?: boolean }) => {
          const hits = intents.map((entry) => ({
            intentId: entry.id,
            score: 0.6,
            collection: "intent-examples-and-keywords",
          }));
          return includeRawResults
            ? {
                hits,
                rawResults: hits.map((hit) => ({
                  filepath: `/snapshot/${hit.collection}/${hit.intentId}-0.md`,
                  score: hit.score,
                })),
              }
            : hits;
        },
      ),
  };
  const qmdIntentIndex = params.qmdIntentIndex ?? defaultQmdIntentIndex;
  const handlers = createHookHandlers({
    api: {
      config: {},
      runtime: {
        agent: { resolveAgentWorkspaceDir: () => "/nonexistent-workspace" },
        state: { resolveStateDir: () => "/nonexistent-state" },
      },
      ...params.api,
    } as unknown as OpenClawPluginApi,
    config: () => resolveConfig(rawConfig),
    refreshLiveConfigFromRuntime: (params.refreshLiveConfigFromRuntime ??
      vi.fn()) as () => void,
    tracker: tracker as never,
    routingSelector: classifier as never,
    turnAssociations: params.turnAssociations,
    bundledSkillsDir: params.bundledSkillsDir,
    dataRoot: params.dataRoot,
    getWorkingSetSkills: params.getWorkingSetSkills,
    qmdSkillIndex: params.qmdSkillIndex as never,
  });

  return {
    handlers,
    tracker,
    classifier,
    topicChecker,
    ensureColdStart,
    commitPromptRecommendation,
    rotate,
    record,
    write,
    emitAgentEvent,
  };
}

export const event = {
  prompt: "implement topic checker",
  messages: [
    {
      role: "user",
      content: "implement topic checker",
      provenance: { kind: "external_user" },
    },
  ],
} as never;
export const ctx = {
  trigger: "user",
  agentId: "main",
  sessionId: "session-1",
  sessionKey: "agent:main:direct:123",
  runId: "run-1",
};

export function emittedPipelineEvents(
  emitAgentEvent: ReturnType<typeof vi.fn>,
) {
  return emitAgentEvent.mock.calls.map((call) => call[0]);
}

export function emittedPhaseStates(emitAgentEvent: ReturnType<typeof vi.fn>) {
  return emittedPipelineEvents(emitAgentEvent).map(
    (event) => `${event.data.phase}:${event.data.state}`,
  );
}

export function qmdIndex(
  params: {
    topicHits?: Array<{
      intentId: string;
      score: number;
      collection: string;
      explain?: unknown;
    }>;
    keywordHits?: Array<{
      intentId: string;
      score: number;
      collection: string;
      explain?: unknown;
    }>;
    keywordSearchUnavailable?: boolean;
    hybridHits?: Array<{
      intentId: string;
      score: number;
      collection: string;
      explain?: unknown;
    }>;
    hybridSearchUnavailable?: boolean;
  } = {},
) {
  const keywordHits = params.keywordHits ?? params.topicHits ?? [];
  const rawResults = (
    hits: readonly {
      intentId: string;
      score: number;
      collection: string;
      explain?: unknown;
    }[],
  ) =>
    hits.map((hit) => ({
      filepath: `/snapshot/${hit.collection}/${hit.intentId}-0.md`,
      score: hit.score,
      ...(hit.explain === undefined ? {} : { explain: hit.explain }),
    }));
  return {
    searchKeywords: vi
      .fn()
      .mockImplementation(
        async ({ includeRawResults }: { includeRawResults?: boolean }) =>
          params.keywordSearchUnavailable
            ? undefined
            : includeRawResults
              ? { hits: keywordHits, rawResults: rawResults(keywordHits) }
              : keywordHits,
      ),
    searchTopicKeywords: vi.fn().mockResolvedValue(params.topicHits ?? []),
    searchIntentExamplesAndKeywords: vi
      .fn()
      .mockImplementation(
        async ({ includeRawResults }: { includeRawResults?: boolean }) => {
          if (params.hybridSearchUnavailable) return undefined;
          const hybridHits = params.hybridHits ?? [];
          return includeRawResults
            ? { hits: hybridHits, rawResults: rawResults(hybridHits) }
            : hybridHits;
        },
      ),
  };
}

export const currentOpenClawMetadata = `[Wed 2026-09-09 23:19 GMT+8] Conversation info: ⟦openclaw:ctx⟧
\`\`\`json
{"sender":{"id":"123456","name":"Fixture Sender","username":"fixture-user"}}
\`\`\``;
