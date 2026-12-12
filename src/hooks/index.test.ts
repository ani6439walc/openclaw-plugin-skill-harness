import {
  defaultTracker,
  createHookHandlers,
  SKILL_HARNESS_SYSTEM_CONTEXT,
  createHandlers,
} from "./handlers.test-helper.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OpenClawPluginApi } from "../api.js";
import { FileLock, sessionsPath } from "../file-utils.js";
import {
  SESSION_CHECKPOINT_WAIT_MS,
  SessionTracker,
} from "../session/tracker.js";
import { resolveConfig } from "../config.js";
import { formatConversationExpansionContext } from "./index.js";
import { SKILL_HARNESS_SYSTEM_CONTEXT as BASE_SKILL_HARNESS_SYSTEM_CONTEXT } from "./system-context.js";

import { emitAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";

vi.mock("openclaw/plugin-sdk/agent-harness-runtime", () => ({
  emitAgentEvent: vi.fn(),
}));

describe("createHookHandlers session cleanup", () => {
  beforeEach(() => {
    vi.spyOn(defaultTracker, "cleanupExpired").mockReturnValue(0);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    "new",
    "reset",
    "idle",
    "daily",
    "compaction",
    "deleted",
    "shutdown",
    "restart",
    "unknown",
    undefined,
  ] as const)(
    "preserves persisted session data when session_end reason is %s",
    async (reason) => {
      const cleanup = vi.spyOn(defaultTracker, "cleanup");

      await createHandlers().onSessionEnd(
        {
          sessionId: "ended-session",
          messageCount: 1,
          reason,
        } as never,
        { sessionId: "ended-session" },
      );

      expect(cleanup).toHaveBeenCalledWith("ended-session", {
        deleteFile: false,
      });
    },
  );

  it.each(["retry", "shutdown"] as const)(
    "flushes both evidence streams after one contended session_end via %s",
    async (recovery) => {
      const root = fs.mkdtempSync(
        path.join(os.tmpdir(), "skill-session-end-lock-"),
      );
      const tracker = SessionTracker.create(root);
      const sessionId = "ended-with-pending-evidence";
      const turnKey = "turn";
      const file = sessionsPath(sessionId + ".json", root);
      const lock = new FileLock(file);
      const runInBackgroundContext = vi.fn(<T>(run: () => T) => run());
      const handlers = createHookHandlers({
        tracker,
        api: {
          config: {},
          lifecycle: { runInBackgroundContext },
        } as OpenClawPluginApi,
        config: () => resolveConfig({}),
      });
      const toolCalls = [
        { toolCallId: "call", name: "read", params: { path: "guide.txt" } },
      ];
      const skillsUsed = [
        { name: "workshop-guide", path: "/skills/workshop-guide/SKILL.md" },
      ];
      const readCurrent = () =>
        JSON.parse(fs.readFileSync(file, "utf8")).current;
      vi.useFakeTimers();
      try {
        await tracker.preparePromptTurn({
          sessionId,
          runId: turnKey,
          agentId: "main",
          input: "fixture",
          startedAt: new Date().toISOString(),
        });
        expect(await lock.acquire()).toBe(true);
        await expect(
          tracker.mergeTurnAndPersist({
            sessionId,
            expectedTurnKey: turnKey,
            bufferToolCalls: true,
            data: { toolCalls, skillsUsed },
          }),
        ).resolves.toBe("applied");

        const ended = handlers.onSessionEnd(
          { sessionId, messageCount: 1 },
          { sessionId },
        );
        await vi.advanceTimersByTimeAsync(SESSION_CHECKPOINT_WAIT_MS);
        await ended;
        expect(vi.getTimerCount()).toBe(1);
        expect(readCurrent()).not.toHaveProperty("toolCalls");
        expect(readCurrent()).not.toHaveProperty("skillsUsed");
        expect(tracker.getCurrentState(sessionId)).toMatchObject({
          toolCalls,
          skillsUsed,
        });

        const drain =
          recovery === "shutdown" ? handlers.disposePromptWork() : undefined;
        lock.release();
        await vi.advanceTimersByTimeAsync(SESSION_CHECKPOINT_WAIT_MS);
        await drain;
        expect(runInBackgroundContext).toHaveBeenCalledTimes(
          recovery === "retry" ? 2 : 1,
        );
        expect(readCurrent()).toMatchObject({ toolCalls, skillsUsed });
        expect(tracker.getCurrentState(sessionId)).toBeUndefined();
      } finally {
        lock.release();
        try {
          const drain = handlers.disposePromptWork();
          await vi.advanceTimersByTimeAsync(2 * SESSION_CHECKPOINT_WAIT_MS);
          await drain;
          tracker.dispose();
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          vi.useRealTimers();
          fs.rmSync(root, { recursive: true, force: true });
        }
      }
    },
  );

  it.each(["new", "shutdown", undefined] as const)(
    "runs expired session retention cleanup when session_end reason is %s",
    async (reason) => {
      const cleanupExpired = vi.spyOn(defaultTracker, "cleanupExpired");

      await createHandlers().onSessionEnd(
        {
          sessionId: "ended-session",
          messageCount: 1,
          reason,
        } as never,
        { sessionId: "ended-session" },
      );

      expect(cleanupExpired).toHaveBeenCalledOnce();
    },
  );
});

describe("createHookHandlers internal turn guards", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(["inter_session", "internal_system"] as const)(
    "skips a current %s turn even when the prompt and history look external",
    async (kind) => {
      const refreshLiveConfigFromRuntime = vi.fn();
      const handlers = createHookHandlers({
        api: { config: {} } as OpenClawPluginApi,
        config: () => resolveConfig({}),
        refreshLiveConfigFromRuntime,
      });

      const result = await handlers.onBeforePromptBuild(
        {
          prompt: "subagent completion payload",
          messages: [
            {
              role: "user",
              content: "previous direct-user question",
              provenance: { kind: "external_user" },
            },
          ],
        },
        {
          trigger: "user",
          inputProvenance: { kind },
          agentId: "main",
          sessionKey: "agent:main:direct:123",
        },
      );

      expect(result).toBeUndefined();
      expect(refreshLiveConfigFromRuntime).not.toHaveBeenCalled();
    },
  );

  it("skips inter-session turns by transcript provenance when hook context lacks it", async () => {
    const refreshLiveConfigFromRuntime = vi.fn();
    const handlers = createHookHandlers({
      api: { config: {} } as OpenClawPluginApi,
      config: () => resolveConfig({}),
      refreshLiveConfigFromRuntime,
    });

    const result = await handlers.onBeforePromptBuild(
      {
        prompt: "subagent completion payload",
        messages: [
          {
            role: "user",
            content: "subagent completion payload",
            provenance: {
              kind: "inter_session",
              sourceTool: "subagent_announce",
            },
          },
        ],
      },
      { trigger: "user", agentId: "main", sessionKey: "agent:main:direct:123" },
    );

    expect(result).toBeUndefined();
    expect(refreshLiveConfigFromRuntime).not.toHaveBeenCalled();
  });

  it("skips legacy inter-session marker turns", async () => {
    const refreshLiveConfigFromRuntime = vi.fn();
    const handlers = createHookHandlers({
      api: { config: {} } as OpenClawPluginApi,
      config: () => resolveConfig({}),
      refreshLiveConfigFromRuntime,
    });

    const result = await handlers.onBeforePromptBuild(
      {
        prompt:
          "[Inter-session message] sourceTool=subagent_announce isUser=false\nThis content was routed by OpenClaw from another session or internal tool.",
        messages: [],
      },
      {
        trigger: "user",
        agentId: "main",
        sessionKey: "agent:main:direct:123",
      },
    );

    expect(result).toBeUndefined();
    expect(refreshLiveConfigFromRuntime).not.toHaveBeenCalled();
  });

  it("skips protected internal completion envelopes", async () => {
    const refreshLiveConfigFromRuntime = vi.fn();
    const handlers = createHookHandlers({
      api: { config: {} } as OpenClawPluginApi,
      config: () => resolveConfig({}),
      refreshLiveConfigFromRuntime,
    });

    const result = await handlers.onBeforePromptBuild(
      {
        prompt:
          "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nOpenClaw runtime context (internal):\nThis context is runtime-generated, not user-authored. Keep internal details private.\n\n[Internal task completion event]\nsource: subagent\nstatus: completed\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
        messages: [
          { role: "user", content: "original question" },
          { role: "assistant", content: "waiting for the subagent" },
        ],
      },
      {
        trigger: "user",
        agentId: "main",
        sessionKey: "agent:main:direct:123",
      },
    );

    expect(result).toBeUndefined();
    expect(refreshLiveConfigFromRuntime).not.toHaveBeenCalled();
  });

  it("injects static context for a scoped non-user trigger without dynamic work", async () => {
    const refreshLiveConfigFromRuntime = vi.fn();
    const handlers = createHookHandlers({
      api: { config: {} } as OpenClawPluginApi,
      config: () => resolveConfig({}),
      refreshLiveConfigFromRuntime,
    });

    const result = await handlers.onBeforePromptBuild(
      { prompt: "heartbeat", messages: [] },
      {
        trigger: "heartbeat",
        agentId: "main",
        sessionKey: "agent:main:direct:123",
      },
    );

    expect(result).toEqual({
      appendSystemContext: SKILL_HARNESS_SYSTEM_CONTEXT,
    });
    expect(refreshLiveConfigFromRuntime).toHaveBeenCalledOnce();
  });

  it("injects static context when trigger is omitted but the session is scoped", async () => {
    const refreshLiveConfigFromRuntime = vi.fn();
    const handlers = createHookHandlers({
      api: { config: {} } as OpenClawPluginApi,
      config: () => resolveConfig({}),
      refreshLiveConfigFromRuntime,
    });

    const result = await handlers.onBeforePromptBuild(
      { prompt: "background task", messages: [] },
      {
        agentId: "main",
        sessionKey: "agent:main:direct:123",
      },
    );

    expect(result).toEqual({
      appendSystemContext: SKILL_HARNESS_SYSTEM_CONTEXT,
    });
    expect(refreshLiveConfigFromRuntime).toHaveBeenCalledOnce();
  });

  it.each([
    "agent:main:direct:123:skill-harness:hint",
    "agent:main:direct:123:subagent:worker",
    "agent:main:dreaming-narrative-light-123",
    "agent:main:direct:123:active-memory:worker",
    "agent:main:internal-session-effects:skill-workshop-review_abc",
  ])("does not inject into excluded session %s", async (sessionKey) => {
    const handlers = createHookHandlers({
      api: { config: {} } as OpenClawPluginApi,
      config: () => resolveConfig({}),
      refreshLiveConfigFromRuntime: vi.fn(),
    });

    const result = await handlers.onBeforePromptBuild(
      { prompt: "internal task", messages: [] },
      {
        trigger: "manual",
        agentId: "main",
        sessionKey,
      },
    );

    expect(result).toBeUndefined();
  });

  it("does not inject working-set context into internal-session-effects even when trigger is omitted", async () => {
    const handlers = createHookHandlers({
      api: { config: {} } as OpenClawPluginApi,
      config: () => resolveConfig({}),
      refreshLiveConfigFromRuntime: vi.fn(),
    });

    const result = await handlers.onBeforePromptBuild(
      { prompt: "Background skill review.", messages: [] },
      {
        agentId: "main",
        sessionKey:
          "agent:main:internal-session-effects:skill-workshop-review_abc",
        sessionId: "internal-session-effects-skill-workshop-review_abc",
      },
    );

    expect(result).toBeUndefined();
  });

  it("injects only base static context for an agent excluded from intent analysis", async () => {
    const handlers = createHookHandlers({
      api: { config: {} } as OpenClawPluginApi,
      config: () =>
        resolveConfig({ routing: { scope: { agents: ["other"] } } }),
      refreshLiveConfigFromRuntime: vi.fn(),
    });

    const result = await handlers.onBeforePromptBuild(
      { prompt: "background task", messages: [] },
      {
        trigger: "heartbeat",
        agentId: "main",
        sessionKey: "agent:main:direct:123",
      },
    );

    expect(result).toEqual({
      appendSystemContext: BASE_SKILL_HARNESS_SYSTEM_CONTEXT,
    });
  });

  it.each([
    {
      label: "disallowed chat type",
      config: { routing: { scope: { chatTypes: ["group"] } } },
      sessionKey: "agent:main:direct:123",
    },
    {
      label: "unresolved chat type",
      config: {},
      sessionKey: "agent:main:main",
    },
  ])(
    "injects static working-set skills without dynamic routing for $label",
    async ({ config, sessionKey }) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "static-scope-"));
      const stateDir = path.join(tmp, "state");
      const workspaceDir = path.join(tmp, "workspace");
      const skillDir = path.join(workspaceDir, "skills", "static-scope");
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(
        path.join(skillDir, "SKILL.md"),
        "---\nname: static-scope\ndescription: Static scope workspace skill.\n---\n",
        "utf8",
      );
      const refreshLiveConfigFromRuntime = vi.fn();
      const classifier = vi.fn();
      const tracker = {
        preparePromptTurn: vi.fn().mockResolvedValue({
          status: "applied",
          identity: { turnKey: "mock-turn", reused: false },
        }),
        mergeTurnAndPersist: vi.fn().mockResolvedValue("applied"),
        getHistoricalIntentRecords: vi.fn().mockReturnValue([]),
        resolveCurrentSessionId: vi.fn().mockReturnValue(undefined),
        listRetainedSessions: vi.fn().mockReturnValue([]),
      };
      const handlers = createHookHandlers({
        api: {
          config: {},
          runtime: {
            state: { resolveStateDir: () => stateDir },
            agent: { resolveAgentWorkspaceDir: () => workspaceDir },
          },
        } as never,
        config: () => resolveConfig(config as never),
        refreshLiveConfigFromRuntime,
        classifier,
        tracker: tracker as never,
      });

      try {
        const result = await handlers.onBeforePromptBuild(
          {
            prompt: "normal external question",
            messages: [
              {
                role: "user",
                content: "normal external question",
                provenance: { kind: "external_user" },
              },
            ],
          },
          {
            trigger: "user",
            agentId: "main",
            sessionId: "static-scope-session",
            sessionKey,
          },
        );
        const systemContext = result?.appendSystemContext ?? "";

        expect(result?.prependContext).toBeUndefined();
        expect(systemContext).toContain(SKILL_HARNESS_SYSTEM_CONTEXT);
        expect(systemContext).toContain("### Working set skills");
        expect(systemContext).toContain("\n- static-scope:");
        expect(systemContext).toContain("Static scope workspace skill.");
        expect(refreshLiveConfigFromRuntime).toHaveBeenCalledOnce();
        expect(classifier).not.toHaveBeenCalled();
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it("does not skip a normal external-user turn", async () => {
    const refreshLiveConfigFromRuntime = vi.fn();
    const tracker = {
      preparePromptTurn: vi.fn().mockResolvedValue({
        status: "applied",
        identity: { turnKey: "normal-turn", reused: false },
      }),
      mergeTurnAndPersist: vi.fn().mockResolvedValue("applied"),
      resolveCurrentSessionId: vi.fn().mockReturnValue(undefined),
      listRetainedSessions: vi.fn().mockReturnValue([]),
    };
    const handlers = createHookHandlers({
      api: { config: {} } as OpenClawPluginApi,
      config: () => resolveConfig({}),
      refreshLiveConfigFromRuntime,
      tracker: tracker as never,
    });

    await handlers.onBeforePromptBuild(
      {
        prompt: "normal question",
        messages: [
          {
            role: "user",
            content: "normal question",
            provenance: { kind: "external_user" },
          },
        ],
      },
      {
        trigger: "user",
        agentId: "main",
        sessionId: "normal-session",
        sessionKey: "agent:main:direct:123",
      },
    );

    expect(refreshLiveConfigFromRuntime).toHaveBeenCalledOnce();
    expect(tracker.preparePromptTurn).toHaveBeenCalled();
  });
});

describe("formatConversationExpansionContext", () => {
  it("returns undefined when conversation is empty", () => {
    expect(formatConversationExpansionContext({})).toBeUndefined();
    expect(
      formatConversationExpansionContext({ conversation: [] }),
    ).toBeUndefined();
  });

  it("formats all conversation turns across multiple turns without slicing to 3 or 120 chars", () => {
    const longText = "a".repeat(200);
    const conversation = [
      { role: "user" as const, text: "turn 1" },
      { role: "assistant" as const, text: "turn 2" },
      { role: "user" as const, text: "turn 3" },
      { role: "assistant" as const, text: "turn 4" },
      { role: "user" as const, text: longText },
    ];

    const result = formatConversationExpansionContext({
      conversation,
    });

    expect(result).toBeDefined();
    expect(result).not.toContain("[Task Context]");
    expect(result).toContain(
      "You are expanding a query for conversational assistant skill & intent routing.",
    );
    expect(result).toContain(
      "ongoing conversation: resolve pronouns, slang, abbreviations",
    );
    expect(result).toContain(
      "not grounded in the query or conversation history",
    );
    expect(result).toContain(
      "Write search queries from the user's perspective",
    );
    expect(result).toContain(
      "Strictly preserve the user's primary language and script",
    );
    expect(result).not.toContain("dialogue");
    expect(result).not.toContain("[Previous Routing State]");
    expect(result).not.toContain("previous_topic");
    expect(result).not.toContain("[Recent Dialogue]");
    expect(result).toContain("Recent conversation:");
    expect(result).toContain("- [user] turn 1");
    expect(result).toContain("- [assistant] turn 2");
    expect(result).toContain("- [user] turn 3");
    expect(result).toContain("- [assistant] turn 4");
    expect(result).toContain(`- [user] ${longText}`);
  });

  it("returns formatted context when candidateTokens is provided even without conversation history", () => {
    const result = formatConversationExpansionContext({
      candidateTokens: ["deploy", "kubernetes"],
    });

    expect(result).toBeDefined();
    expect(result).toContain(
      "You are expanding a query for conversational assistant skill & intent routing.",
    );
    expect(result).toContain(
      "Detected candidate skill terms in user query:\ndeploy, kubernetes",
    );
    expect(result).not.toContain("Recent conversation:");
  });

  it("includes both candidateTokens and conversation history when both exist", () => {
    const conversation = [
      { role: "user" as const, text: "turn 1" },
      { role: "assistant" as const, text: "turn 2" },
    ];

    const result = formatConversationExpansionContext({
      conversation,
      candidateTokens: ["docker"],
    });

    expect(result).toBeDefined();
    expect(result).toContain(
      "Detected candidate skill terms in user query:\ndocker",
    );
    expect(result).toContain(
      "Recent conversation:\n- [user] turn 1\n- [assistant] turn 2",
    );
  });
});
