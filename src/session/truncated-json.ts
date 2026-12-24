export type TruncatedJsonField =
  | {
      complete: true;
      kind: "primitive";
      value: string | number | boolean | null;
    }
  | { complete: true; kind: "object" | "array" }
  | { complete: false; kind: "string"; prefix: string }
  | { complete: false; kind: "object" | "array" };

export function isCompletePrimitiveField(
  field: TruncatedJsonField | undefined,
): field is {
  complete: true;
  kind: "primitive";
  value: string | number | boolean | null;
} {
  return field?.complete === true && field.kind === "primitive";
}

export interface TruncatedJsonObjectPrefix {
  fields: Map<string, TruncatedJsonField>;
  truncated: boolean;
  hadTruncationMarker: boolean;
}

const TRAILING_TRUNCATION_MARKER_RE =
  /(?:\r?\n)?(?:…\(truncated\)…|\.\.\.\(truncated\)\.\.\.|\.\.\.\(live output truncated\)\.\.\.|\[…truncated…\]|\[truncated\])$/i;

export function stripTrailingTruncationMarker(text: string): {
  body: string;
  hadMarker: boolean;
} {
  if (typeof text !== "string") return { body: "", hadMarker: false };
  const match = TRAILING_TRUNCATION_MARKER_RE.exec(text);
  if (!match) return { body: text, hadMarker: false };
  return {
    body: text.slice(0, match.index),
    hadMarker: true,
  };
}

function isJsonWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function skipWhitespace(text: string, start: number): number {
  let index = start;
  while (index < text.length && isJsonWhitespace(text.charCodeAt(index))) {
    index += 1;
  }
  return index;
}

function isHexDigit(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

function isSimpleEscape(ch: string): boolean {
  return (
    ch === '"' ||
    ch === "\\" ||
    ch === "/" ||
    ch === "b" ||
    ch === "f" ||
    ch === "n" ||
    ch === "r" ||
    ch === "t"
  );
}

type StringScanResult =
  | { status: "complete"; value: string; nextIndex: number }
  | { status: "truncated"; prefix: string }
  | { status: "invalid" };

function scanJsonString(text: string, start: number): StringScanResult {
  if (text[start] !== '"') return { status: "invalid" };
  let index = start + 1;
  let safeEnd = index;

  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code < 0x20) return { status: "invalid" };
    if (code === 0x22) {
      // '"'
      try {
        const value = JSON.parse(text.slice(start, index + 1)) as unknown;
        if (typeof value !== "string") return { status: "invalid" };
        return { status: "complete", value, nextIndex: index + 1 };
      } catch {
        return { status: "invalid" };
      }
    }
    if (code === 0x5c) {
      // '\\'
      if (index + 1 >= text.length) {
        return decodeTruncatedPrefix(text, start + 1, safeEnd);
      }
      const next = text[index + 1];
      if (isSimpleEscape(next)) {
        index += 2;
        safeEnd = index;
        continue;
      }
      if (next === "u") {
        if (index + 6 > text.length) {
          for (let offset = index + 2; offset < text.length; offset += 1) {
            if (!isHexDigit(text.charCodeAt(offset))) {
              return { status: "invalid" };
            }
          }
          return decodeTruncatedPrefix(text, start + 1, safeEnd);
        }
        for (let offset = index + 2; offset < index + 6; offset += 1) {
          if (!isHexDigit(text.charCodeAt(offset))) {
            return { status: "invalid" };
          }
        }
        index += 6;
        safeEnd = index;
        continue;
      }
      return { status: "invalid" };
    }
    index += 1;
    safeEnd = index;
  }

  return decodeTruncatedPrefix(text, start + 1, safeEnd);
}

function decodeTruncatedPrefix(
  text: string,
  contentStart: number,
  safeEnd: number,
): StringScanResult {
  if (safeEnd <= contentStart) return { status: "truncated", prefix: "" };
  try {
    const prefix = JSON.parse(
      `"${text.slice(contentStart, safeEnd)}"`,
    ) as unknown;
    return typeof prefix === "string"
      ? { status: "truncated", prefix }
      : { status: "invalid" };
  } catch {
    return { status: "invalid" };
  }
}

type ContainerScanResult =
  | { status: "complete"; nextIndex: number }
  | { status: "truncated" }
  | { status: "invalid" };

function scanJsonContainer(text: string, start: number): ContainerScanResult {
  const stack: string[] = [];
  let index = start;

  while (index < text.length) {
    const ch = text[index];
    if (ch === '"') {
      const scanned = scanJsonString(text, index);
      if (scanned.status === "invalid") return { status: "invalid" };
      if (scanned.status === "truncated") return { status: "truncated" };
      index = scanned.nextIndex;
      continue;
    }
    if (ch === "{") {
      stack.push("}");
      index += 1;
      continue;
    }
    if (ch === "[") {
      stack.push("]");
      index += 1;
      continue;
    }
    if (ch === "}" || ch === "]") {
      if (stack.pop() !== ch) return { status: "invalid" };
      index += 1;
      if (stack.length === 0) return { status: "complete", nextIndex: index };
      continue;
    }
    index += 1;
  }

  return { status: "truncated" };
}

function isValueDelimiter(text: string, index: number): boolean {
  if (index >= text.length) return true;
  const code = text.charCodeAt(index);
  return isJsonWhitespace(code) || code === 0x2c || code === 0x7d; // ',' or '}'
}

/**
 * Lexes top-level `"key": value` pairs from a JSON object that may have been
 * truncated before completion. Never matches keys nested inside string values
 * or child objects/arrays, and fails closed on non-JSON syntax.
 */
export function scanTruncatedJsonObjectPrefix(
  text: string,
): TruncatedJsonObjectPrefix | undefined {
  const { body, hadMarker } = stripTrailingTruncationMarker(text);
  let index = skipWhitespace(body, 0);
  if (index >= body.length || body[index] !== "{") return;
  index += 1;

  const fields = new Map<string, TruncatedJsonField>();

  while (true) {
    index = skipWhitespace(body, index);
    if (index >= body.length) {
      return { fields, truncated: true, hadTruncationMarker: hadMarker };
    }
    if (body[index] === "}") {
      const trailing = skipWhitespace(body, index + 1);
      if (trailing !== body.length) return;
      return { fields, truncated: hadMarker, hadTruncationMarker: hadMarker };
    }

    const keyScan = scanJsonString(body, index);
    if (keyScan.status === "invalid") return;
    if (keyScan.status === "truncated") {
      return { fields, truncated: true, hadTruncationMarker: hadMarker };
    }
    const key = keyScan.value;
    index = skipWhitespace(body, keyScan.nextIndex);
    if (index >= body.length) {
      return { fields, truncated: true, hadTruncationMarker: hadMarker };
    }
    if (body[index] !== ":") return;
    index = skipWhitespace(body, index + 1);
    if (index >= body.length) {
      return { fields, truncated: true, hadTruncationMarker: hadMarker };
    }

    const ch = body[index];
    if (ch === '"') {
      const valueScan = scanJsonString(body, index);
      if (valueScan.status === "invalid") return;
      if (valueScan.status === "truncated") {
        fields.set(key, {
          complete: false,
          kind: "string",
          prefix: valueScan.prefix,
        });
        return { fields, truncated: true, hadTruncationMarker: hadMarker };
      }
      fields.set(key, {
        complete: true,
        kind: "primitive",
        value: valueScan.value,
      });
      index = valueScan.nextIndex;
    } else if (ch === "{" || ch === "[") {
      const kind = ch === "{" ? "object" : "array";
      const containerScan = scanJsonContainer(body, index);
      if (containerScan.status === "invalid") return;
      if (containerScan.status === "truncated") {
        fields.set(key, { complete: false, kind });
        return { fields, truncated: true, hadTruncationMarker: hadMarker };
      }
      fields.set(key, { complete: true, kind });
      index = containerScan.nextIndex;
    } else if (ch === "t" || ch === "f" || ch === "n") {
      const literal = ch === "t" ? "true" : ch === "f" ? "false" : "null";
      const value = ch === "t" ? true : ch === "f" ? false : null;
      const remaining = body.length - index;
      if (remaining < literal.length) {
        if (literal.startsWith(body.slice(index))) {
          return { fields, truncated: true, hadTruncationMarker: hadMarker };
        }
        return;
      }
      if (
        body.slice(index, index + literal.length) !== literal ||
        !isValueDelimiter(body, index + literal.length)
      ) {
        return;
      }
      fields.set(key, { complete: true, kind: "primitive", value });
      index += literal.length;
    } else if (ch === "-" || (ch >= "0" && ch <= "9")) {
      let end = index;
      while (end < body.length && !isValueDelimiter(body, end)) {
        end += 1;
      }
      if (end >= body.length) {
        // Truncated right inside or immediately after a number token.
        return { fields, truncated: true, hadTruncationMarker: hadMarker };
      }
      let parsedNumber: unknown;
      try {
        parsedNumber = JSON.parse(body.slice(index, end)) as unknown;
      } catch {
        return;
      }
      if (typeof parsedNumber !== "number") return;
      fields.set(key, {
        complete: true,
        kind: "primitive",
        value: parsedNumber,
      });
      index = end;
    } else {
      return;
    }

    index = skipWhitespace(body, index);
    if (index >= body.length) {
      return { fields, truncated: true, hadTruncationMarker: hadMarker };
    }
    if (body[index] === ",") {
      index += 1;
      continue;
    }
    if (body[index] === "}") {
      const trailing = skipWhitespace(body, index + 1);
      if (trailing !== body.length) return;
      return { fields, truncated: hadMarker, hadTruncationMarker: hadMarker };
    }
    return;
  }
}
