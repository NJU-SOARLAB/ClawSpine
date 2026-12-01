import type { JsonObject } from "@clawspine/core";
import type { ArenaBackendDescription } from "./backend-port.js";

/** Propagate backend-authored references without generating aliases or detections. */
export function arenaAuthoredSceneContext(description: Pick<ArenaBackendDescription, "sceneCatalog">): JsonObject {
  const catalog = description.sceneCatalog;
  if (catalog === undefined || catalog === null) return {
    sceneCatalog: null,
    referenceGrounding: "No authored alias catalog is available; do not invent reference mappings or support/floor facts.",
  };
  if (typeof catalog !== "object" || Array.isArray(catalog)) throw new Error("ARENA_SCENE_CATALOG_UNVERIFIED");
  const provenance = catalog.provenance;
  if (provenance === null || typeof provenance !== "object" || Array.isArray(provenance)
    || provenance.kind !== "authored-pinned-arena-scene-metadata" || provenance.actualStagePathsVerified !== true
    || provenance.detectorPrediction !== false || provenance.physicalCompletionEvidence !== false) {
    throw new Error("ARENA_SCENE_CATALOG_UNVERIFIED");
  }
  return {
    sceneCatalog: structuredClone(catalog),
    referenceGrounding: "The scene catalog is authoritative authored metadata for asset aliases and verified support relations, not a detector prediction, safety verdict, or physical success proof. Explicit aliases and translations bound to one asset identify that same object, not a substitution. Keep every measured pose's original frame/time. Negative world z alone does not prove below-floor geometry; no floor transform may be invented. Missing, ambiguous, or observation-contradicted references remain unresolved and cannot authorize motion.",
  };
}
