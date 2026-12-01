// Canonical report suite labels are the mapping keys; slugs are accepted at receipt boundaries.
const labels={r2r_ce:'R2R-CE',rxr_ce:'RxR-CE',hm3d_objectnav:'HM3D ObjectNav',hm3d_ovon:'HM3D-OVON',goat_bench:'GOAT',mp3d_eqa:'MP3D-EQA',g1_sonic:'G1 Sonic'};
export function baselineCandidateForSuite(run,suite){
  const key=labels[suite]||suite;
  const mapping=run.baseline_candidates_by_suite;
  const value=mapping&&typeof mapping==='object'&&!Array.isArray(mapping)&&Object.hasOwn(mapping,key)?mapping[key]:null;
  return typeof value==='string'&&value.trim()?value:(run.baseline_candidate_id||'B0');
}
