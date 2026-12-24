import { describe, expect, it } from "vitest";
import { scanTruncatedJsonObjectPrefix } from "./truncated-json.js";

describe("scanTruncatedJsonObjectPrefix", () => {
  it("extracts top-level fields before mid-string truncation with OpenClaw suffix", () => {
    const raw =
      '{\n  "success": true,\n  "name": "synth-skill",\n  "path": "/skills/synth-skill/SKILL.md",\n  "content": "line 1\\nline 2\\n' +
      "a".repeat(200) +
      "\n…(truncated)…";
    const result = scanTruncatedJsonObjectPrefix(raw);
    expect(result).toBeDefined();
    expect(result?.truncated).toBe(true);
    expect(result?.hadTruncationMarker).toBe(true);
    expect(result?.fields.get("success")).toEqual({
      complete: true,
      kind: "primitive",
      value: true,
    });
    expect(result?.fields.get("name")).toEqual({
      complete: true,
      kind: "primitive",
      value: "synth-skill",
    });
    expect(result?.fields.get("path")).toEqual({
      complete: true,
      kind: "primitive",
      value: "/skills/synth-skill/SKILL.md",
    });
    const content = result?.fields.get("content");
    expect(content).toEqual({
      complete: false,
      kind: "string",
      prefix: expect.stringContaining("line 1\nline 2\n"),
    });
  });

  it("handles truncation in the middle of backslash and unicode escapes", () => {
    const cutAfterSlash =
      '{"success":true,"name":"escape-skill","content":"hello world\\\n…(truncated)…';
    const slashResult = scanTruncatedJsonObjectPrefix(cutAfterSlash);
    expect(slashResult?.truncated).toBe(true);
    expect(slashResult?.fields.get("content")).toEqual({
      complete: false,
      kind: "string",
      prefix: "hello world",
    });

    const cutMidUnicode =
      '{"success":true,"name":"escape-skill","content":"hello \\u00\n…(truncated)…';
    const unicodeResult = scanTruncatedJsonObjectPrefix(cutMidUnicode);
    expect(unicodeResult?.truncated).toBe(true);
    expect(unicodeResult?.fields.get("content")).toEqual({
      complete: false,
      kind: "string",
      prefix: "hello ",
    });
  });

  it("skips nested objects/arrays cleanly and fails closed on non-JSON input", () => {
    const withNested =
      '{"meta":{"success":false,"error":"nested"},"items":[1,2,{"file":"nested.md"}],"success":true,"name":"nested-ok","content":"body text';
    const parsed = scanTruncatedJsonObjectPrefix(withNested);
    expect(parsed?.fields.get("success")).toEqual({
      complete: true,
      kind: "primitive",
      value: true,
    });
    expect(parsed?.fields.has("error")).toBe(false);
    expect(parsed?.fields.has("file")).toBe(false);

    expect(scanTruncatedJsonObjectPrefix("not json at all")).toBeUndefined();
    expect(scanTruncatedJsonObjectPrefix('{"success": truex}')).toBeUndefined();
    expect(
      scanTruncatedJsonObjectPrefix(
        '{"success":true,"content":"raw\nnewline"}',
      ),
    ).toBeUndefined();
  });
});
