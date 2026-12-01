import type { JsonObject, JsonValue } from "@clawspine/core";

/** Complete JSON tool outputs below DSH's 50,000-character host-spill limit. */
export const OBSERVATION_PAGE_MAX_CHARS = 32_000;
export const observationPagingProperties = {
  path: { type: "string", maxLength: 2048, description: "JSON Pointer into this tool's measured result. Copy a returned observationReference.path; empty means root. This is not a file path." },
  offset: { type: "integer", minimum: 0, description: "Continue at pagination.nextOffset within the selected container/string." },
  limit: { type: "integer", minimum: 1, maximum: 8192, description: "Maximum entries (default 32) or string characters (default 8192); response may return fewer to fit." },
} as const;
export const observationPageParameters = { type: "object", properties: observationPagingProperties, additionalProperties: false } as const;

function queryOptions(args: unknown) {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("OBSERVATION_PAGE_ARGUMENTS_INVALID");
  const value = args as Record<string, unknown>;
  if (Object.keys(value).some(key => !["path", "offset", "limit"].includes(key))) throw new Error("OBSERVATION_PAGE_ARGUMENTS_INVALID");
  const path = value.path ?? "", offset = value.offset ?? 0, limit = value.limit;
  if (typeof path !== "string" || path.length > 2048 || path !== "" && !path.startsWith("/") || /~(?:[^01]|$)/.test(path)
    || !Number.isSafeInteger(offset) || (offset as number) < 0
    || limit !== undefined && (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > 8192)) throw new Error("OBSERVATION_PAGE_ARGUMENTS_INVALID");
  return { path, offset: offset as number, limit: limit as number | undefined };
}
const pointerPart = (key: string) => key.replaceAll("~", "~0").replaceAll("/", "~1");
const kindOf = (value: JsonValue) => value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
function select(root: JsonObject, path: string): JsonValue {
  let value: JsonValue = root;
  for (const encoded of path === "" ? [] : path.slice(1).split("/")) {
    const key = encoded.replaceAll("~1", "/").replaceAll("~0", "~");
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)
      || Array.isArray(value) && !/^(?:0|[1-9][0-9]*)$/.test(key)) throw new Error("OBSERVATION_PATH_NOT_OBSERVED");
    value = (value as JsonObject)[key]!;
  }
  return value;
}

/** Only a model-visible transport projection. Never mutate internal safety/UI evidence. */
export function boundedJsonObservation(root: JsonObject, args: unknown = {}): JsonObject {
  const query = queryOptions(args), original = JSON.stringify(root);
  if (query.path === "" && query.offset === 0 && query.limit === undefined && original.length <= OBSERVATION_PAGE_MAX_CHARS) return JSON.parse(original) as JsonObject;
  const selected = select(root, query.path), type = kindOf(selected);
  const entries = selected !== null && typeof selected === "object"
    ? (Array.isArray(selected) ? selected.map((value, index) => [String(index), value] as const) : Object.entries(selected).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : [];
  const total = type === "string" ? (selected as string).length : entries.length;
  const limit = query.limit ?? (type === "string" ? 8192 : 32);
  const sourceIdentity = Object.fromEntries(["robotId", "capturedAtMs", "observedAtMs", "clock", "sequence", "simTimeS", "acquisitionAgeMs", "synchronized"]
    .filter(key => Object.hasOwn(root, key)).map(key => [key, structuredClone(root[key]!)]));
  const make = (value: JsonValue, returned: number, references: string[]): JsonObject => ({
    observation: value,
    sourceIdentity,
    pagination: { protocol: "clawspine.observation-page.v1", path: query.path, kind: type, offset: query.offset,
      totalEntriesOrCharacters: total, returnedEntriesOrCharacters: returned,
      nextOffset: query.offset + returned < total ? query.offset + returned : null,
      complete: query.offset === 0 && query.offset + returned >= total && references.length === 0,
      deferredPaths: references, consistency: "Each tool call reads current measured state; pages are not an atomic historical snapshot.",
      usage: "Follow nextOffset with the same path. Large children are explicit observationReference values: read their path with this same tool. No fields were replaced with invented measurements; no host-file access is required." },
  });
  if (type === "string") {
    for (let count = Math.min(limit, Math.max(0, total - query.offset)); count >= 0; count = count > 1 ? Math.floor(count / 2) : count - 1) {
      const result = make((selected as string).slice(query.offset, query.offset + count), count, []);
      if (JSON.stringify(result).length <= OBSERVATION_PAGE_MAX_CHARS && (count > 0 || query.offset >= total)) return result;
    }
    throw new Error("OBSERVATION_PAGE_TOO_LARGE");
  }
  if (selected === null || typeof selected !== "object") {
    if (query.offset !== 0) throw new Error("OBSERVATION_SCALAR_OFFSET_INVALID");
    const result = make(selected, 0, []);
    if (JSON.stringify(result).length > OBSERVATION_PAGE_MAX_CHARS) throw new Error("OBSERVATION_PAGE_TOO_LARGE");
    return result;
  }
  const output: JsonObject | JsonValue[] = Array.isArray(selected) ? [] : Object.create(null) as JsonObject;
  const references: string[] = []; let returned = 0;
  for (const [key, raw] of entries.slice(query.offset, query.offset + limit)) {
    const childPath = query.path + "/" + pointerPart(key), isReference = JSON.stringify(raw).length > 4000;
    if (childPath.length > 2048) throw new Error("OBSERVATION_PATH_TOO_LONG");
    const value: JsonValue = isReference ? { observationReference: { path: childPath, kind: kindOf(raw),
      entriesOrCharacters: typeof raw === "string" ? raw.length : raw !== null && typeof raw === "object" ? Object.keys(raw).length : 0 } } : structuredClone(raw);
    if (Array.isArray(output)) output.push(value); else output[key] = value;
    if (isReference) references.push(childPath);
    if (JSON.stringify(make(output, returned + 1, references)).length > OBSERVATION_PAGE_MAX_CHARS) {
      if (Array.isArray(output)) output.pop(); else delete output[key];
      if (isReference) references.pop();
      break;
    }
    returned++;
  }
  if (returned === 0 && query.offset < total) throw new Error("OBSERVATION_PAGE_TOO_LARGE");
  const result = make(output, returned, references);
  if (JSON.stringify(result).length > OBSERVATION_PAGE_MAX_CHARS) throw new Error("OBSERVATION_PAGE_TOO_LARGE");
  return result;
}
