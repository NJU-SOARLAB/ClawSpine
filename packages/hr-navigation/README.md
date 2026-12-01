# @clawspine/hr-navigation

Installs two independent DSH Agent specs so each session retains one terminal
contract: `hr-navigation` commits
`navigation_complete({ runId, status, finalPose, reason })`; the read-only
`vision-observer` commits
`vision_observation({ runId, objects, freeSpace, hazards, confidence })`.
Both require an explicitly bound text+image `vision` model. No Spatial RAG is
included.
