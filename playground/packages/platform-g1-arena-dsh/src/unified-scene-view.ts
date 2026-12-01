import type { JsonObject } from "@clawspine/core";
import type { SimDescription, SimSnapshot } from "./unified-contract.js";

// Native DSH spills text above 50,000 characters to host files. Robot agents
// deliberately have no host-file tools, so return complete bounded JSON pages.
export const SCENE_PAGE_MAX_CHARS = 32_000;
export const readSceneParameters = { type: "object", properties: {
  offset: { type: "integer", minimum: 0, description: "Object-page offset from nextOffset; IDs are sorted, not ranked by a task." },
  limit: { type: "integer", minimum: 1, maximum: 20, description: "Requested objects or joints per page; default 12, may shrink to fit." },
  objectId: { type: "string", minLength: 1, maxLength: 512, description: "An observed catalog ID, for full object metadata and paginated joints." },
  jointOffset: { type: "integer", minimum: 0, description: "Joint offset for objectId, from nextJointOffset." },
}, additionalProperties: false } as const;

function options(args: unknown) {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("SIM_SCENE_PAGE_ARGUMENTS_INVALID");
  const value = args as Record<string, unknown>;
  if (Object.keys(value).some(key => !["offset", "limit", "objectId", "jointOffset"].includes(key))) throw new Error("SIM_SCENE_PAGE_ARGUMENTS_INVALID");
  const offset = value.offset ?? 0, limit = value.limit ?? 12, jointOffset = value.jointOffset ?? 0;
  if (![offset, limit, jointOffset].every(Number.isSafeInteger) || (offset as number) < 0 || (jointOffset as number) < 0
    || (limit as number) < 1 || (limit as number) > 20) throw new Error("SIM_SCENE_PAGE_ARGUMENTS_INVALID");
  const objectId = value.objectId;
  if (objectId !== undefined && (typeof objectId !== "string" || !objectId.trim() || objectId.length > 512)) throw new Error("SIM_SCENE_PAGE_ARGUMENTS_INVALID");
  if (objectId === undefined ? jointOffset !== 0 : offset !== 0) throw new Error("SIM_SCENE_PAGE_OFFSETS_MIXED");
  return { offset: offset as number, limit: limit as number, jointOffset: jointOffset as number, objectId: objectId as string | undefined };
}

/** Observed catalog only; no goal, affinity ranking, object whitelist or oracle. */
export function sceneViewPage(description: SimDescription, snapshot: SimSnapshot, args: unknown): JsonObject {
  const query = options(args), ids = Object.keys(snapshot.objects).sort();
  if (query.objectId !== undefined && !Object.hasOwn(snapshot.objects, query.objectId)) throw new Error("SIM_SCENE_OBJECT_NOT_OBSERVED");
  const object = query.objectId === undefined ? undefined : snapshot.objects[query.objectId];
  if (object !== undefined && (!object || typeof object !== "object" || Array.isArray(object))) throw new Error("SIM_SCENE_OBJECT_INVALID");
  const metadata = object as JsonObject | undefined;
  const joints = Array.isArray(metadata?.joints) ? metadata.joints : [];
  for (let count = query.limit; count >= 0; count--) {
    const objects: JsonObject = Object.create(null) as JsonObject;
    const selected = query.objectId === undefined ? ids.slice(query.offset, query.offset + count) : [query.objectId];
    for (const id of selected) {
      const raw = snapshot.objects[id];
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("SIM_SCENE_OBJECT_INVALID");
      const { joints: rawJoints, ...rest } = raw;
      objects[id] = query.objectId === undefined
        ? { ...rest, jointCount: Array.isArray(rawJoints) ? rawJoints.length : 0, jointsOmitted: true }
        : { ...rest, joints: joints.slice(query.jointOffset, query.jointOffset + count), jointCount: joints.length };
    }
    const detail = query.objectId !== undefined, remaining = detail ? joints.length - query.jointOffset : ids.length - query.offset;
    if (remaining > 0 && count === 0) break; // Never silently return an empty/inaccessible page.
    const page = { mode: detail ? "object-detail" : "object-index", totalObjects: ids.length,
      offset: detail ? null : query.offset, returnedObjects: selected.length,
      nextOffset: !detail && query.offset + selected.length < ids.length ? query.offset + selected.length : null,
      objectId: query.objectId ?? null, jointOffset: detail ? query.jointOffset : null,
      returnedJoints: detail ? Math.max(0, Math.min(count, remaining)) : null,
      totalJoints: detail ? joints.length : null,
      nextJointOffset: detail && query.jointOffset + count < joints.length ? query.jointOffset + count : null,
      consistency: "IDs sorted within this measured snapshot; subsequent pages are new live observations, not an atomic historical snapshot.",
      usage: "Use nextOffset to enumerate objects. Use objectId for full metadata and joint pages, then nextJointOffset. Index pages omit joints explicitly. No host-file access is needed." };
    const result = JSON.parse(JSON.stringify({ description, snapshot: { ...snapshot, objects }, page,
      semantics: "Observed scene and execution state, not private task predicates or a reference plan." })) as JsonObject;
    if (JSON.stringify(result).length <= SCENE_PAGE_MAX_CHARS) return result;
  }
  throw new Error("SIM_SCENE_SINGLE_RECORD_TOO_LARGE: no truncated JSON or inaccessible host-file spill was returned");
}
