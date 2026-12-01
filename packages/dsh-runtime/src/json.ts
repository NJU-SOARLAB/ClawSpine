import type { JsonValue } from "./compat/index.js";

function isPlainRecord(value: object): value is Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function freezeJson(value: JsonValue): JsonValue {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    for (const item of value) freezeJson(item);
    return Object.freeze(value) as JsonValue;
  }
  for (const item of Object.values(value)) freezeJson(item);
  return Object.freeze(value);
}

/**
 * Copy a value across the same lossless-JSON boundary expected by DSH tools
 * and session events. Functions, exotic objects, cycles and non-finite numbers
 * are rejected instead of being silently coerced by JSON.stringify().
 */
export function snapshotJson(value: unknown, label: string): JsonValue {
  const ancestors = new Set<object>();

  const visit = (candidate: unknown, path: string): JsonValue => {
    if (candidate === null || typeof candidate === "string" || typeof candidate === "boolean") {
      return candidate;
    }
    if (typeof candidate === "number") {
      if (!Number.isFinite(candidate) || Object.is(candidate, -0)) {
        throw new TypeError(`${label}${path} must contain only finite JSON numbers`);
      }
      return candidate;
    }
    if (typeof candidate !== "object") {
      throw new TypeError(`${label}${path} is not lossless JSON`);
    }
    if (ancestors.has(candidate)) {
      throw new TypeError(`${label}${path} contains a cycle`);
    }
    ancestors.add(candidate);
    try {
      if (Array.isArray(candidate)) {
        const result: JsonValue[] = [];
        for (let index = 0; index < candidate.length; index += 1) {
          if (!Object.hasOwn(candidate, index)) {
            throw new TypeError(`${label}${path}[${index}] is a sparse array entry`);
          }
          result.push(visit(candidate[index], `${path}[${index}]`));
        }
        return result;
      }
      if (!isPlainRecord(candidate)) {
        throw new TypeError(`${label}${path} must be a plain JSON object`);
      }
      const result: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
      for (const [key, item] of Object.entries(candidate)) {
        result[key] = visit(item, `${path}.${key}`);
      }
      return result;
    } finally {
      ancestors.delete(candidate);
    }
  };

  return freezeJson(visit(value, ""));
}

export function assertNonEmptyIdentifier(value: string, label: string): void {
  if (!/^[a-z][a-z0-9._-]*$/.test(value)) {
    throw new TypeError(`${label} must match /^[a-z][a-z0-9._-]*$/`);
  }
}

export function assertRunId(value: string, label = "runId"): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) {
    throw new TypeError(`${label} must be 1-128 portable identifier characters`);
  }
}

export function stableJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key]!)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function assertToolName(value: string, label: string): void {
  if (!/^[a-z][a-z0-9_]*$/.test(value)) {
    throw new TypeError(`${label} must match /^[a-z][a-z0-9_]*$/`);
  }
}
