import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { emitAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";
import { emitPipelineEvent } from "./pipeline-events.js";

vi.mock("openclaw/plugin-sdk/agent-harness-runtime", () => ({
  emitAgentEvent: vi.fn(),
}));

const mockEmitAgentEvent = vi.mocked(emitAgentEvent);

it("does not retain the removed generated-hint pipeline phase", () => {
  const source = readFileSync(
    new URL("./pipeline-events.ts", import.meta.url),
    "utf8",
  );

  expect(source).not.toContain(["hint", "generate"].join("-"));
});

it("rounds confidence to two decimal places before emitting", () => {
  mockEmitAgentEvent.mockClear();

  emitPipelineEvent(
    { runId: "test-run" },
    "test-session",
    "name-match",
    "completed",
    {
      injectedSkills: ["meme-maker"],
      confidence: 0.7688711881637573,
      reason: "direct-retrieval",
    },
  );

  expect(mockEmitAgentEvent).toHaveBeenCalledWith({
    runId: "test-run",
    sessionKey: "test-session",
    stream: "plugin:skill-harness",
    data: {
      kind: "skill-harness.pipeline",
      phase: "name-match",
      state: "completed",
      sessionKey: "test-session",
      injectedSkills: ["meme-maker"],
      confidence: 0.77,
      reason: "direct-retrieval",
    },
  });
});

it("omits empty reasons before emitting", () => {
  for (const reason of ["", "  ", []]) {
    mockEmitAgentEvent.mockClear();

    emitPipelineEvent(
      { runId: "test-run" },
      "test-session",
      "rerank",
      "completed",
      { reason },
    );

    expect(mockEmitAgentEvent.mock.calls[0]?.[0].data).not.toHaveProperty(
      "reason",
    );
  }
});

it("preserves valid probability and threshold precision for Decision outcomes", () => {
  mockEmitAgentEvent.mockClear();
  emitPipelineEvent({ runId: "run" }, "session", "pipeline", "skipped", {
    decision: "skip",
    reason: "below_threshold",
    decisionReason: "below_threshold",
    probability: 0.499,
    threshold: 0.4999,
    durationMs: 42,
  });

  expect(mockEmitAgentEvent).toHaveBeenCalledExactlyOnceWith({
    runId: "run",
    sessionKey: "session",
    stream: "plugin:skill-harness",
    data: {
      kind: "skill-harness.pipeline",
      phase: "pipeline",
      state: "skipped",
      sessionKey: "session",
      decision: "skip",
      reason: "below_threshold",
      decisionReason: "below_threshold",
      probability: 0.499,
      threshold: 0.4999,
      durationMs: 42,
    },
  });
});

it.each([NaN, Infinity, -0.01, 1.01])(
  "omits invalid Decision probabilities and thresholds (%s)",
  (invalid) => {
    mockEmitAgentEvent.mockClear();
    emitPipelineEvent({ runId: "run" }, "session", "decision", "completed", {
      probability: invalid,
      threshold: invalid,
    });

    expect(mockEmitAgentEvent.mock.calls[0][0].data).toEqual({
      kind: "skill-harness.pipeline",
      phase: "decision",
      state: "completed",
      sessionKey: "session",
    });
  },
);

it("preserves the inclusive endpoints of the Decision probability range", () => {
  mockEmitAgentEvent.mockClear();
  emitPipelineEvent({ runId: "run" }, "session", "decision", "completed", {
    probability: 1,
    threshold: 0,
  });
  expect(mockEmitAgentEvent.mock.calls[0][0].data).toMatchObject({
    probability: 1,
    threshold: 0,
  });
});
