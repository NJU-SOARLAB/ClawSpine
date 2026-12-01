import { describe, expect, it } from "vitest";
import { arenaAuthoredSceneContext } from "../src/scene-grounding.js";

const catalog = {
  provenance: { kind: "authored-pinned-arena-scene-metadata", actualStagePathsVerified: true,
    detectorPrediction: false, physicalCompletionEvidence: false, nativeTaskDescription: "test-only authored transfer" },
  objects: { blue_sorting_bin: { objectId: "blue_sorting_bin", aliases: ["blue bin", "蓝色筐"],
    measuredPose: { frame: "world", position: { x: 0, y: 0, z: -0.2 } }, measuredAtMs: 100 } },
  supportRelations: [{ subjectObjectId: "blue_sorting_bin", relation: "authored-on", supportPrimPath: "/test/table" }],
  coordinateCaveat: "World origin is not a floor-height measurement.",
};
describe("backend-authored scene grounding", () => {
  it("preserves exact backend aliases, support provenance and original measured frame without inventing perception", () => {
    const result = arenaAuthoredSceneContext({ sceneCatalog: catalog });
    expect(result.sceneCatalog).toEqual(catalog);
    expect(result.sceneCatalog).not.toBe(catalog);
    expect(String(result.referenceGrounding)).toContain("not a detector prediction");
    expect(String(result.referenceGrounding)).toContain("Negative world z alone");
    expect(String(result.referenceGrounding)).toContain("Missing, ambiguous");
  });
  it("keeps a missing catalog explicit and rejects unverified stage or falsely claimed detector/completion provenance", () => {
    expect(arenaAuthoredSceneContext({}).sceneCatalog).toBeNull();
    for (const invalid of [{ actualStagePathsVerified: false }, { detectorPrediction: true },
      { physicalCompletionEvidence: true }, { kind: "model-guessed-aliases" }]) {
      expect(() => arenaAuthoredSceneContext({ sceneCatalog: { ...catalog,
        provenance: { ...catalog.provenance, ...invalid } } })).toThrow(/UNVERIFIED/);
    }
  });
});
