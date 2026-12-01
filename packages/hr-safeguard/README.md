# @clawspine/hr-safeguard

Native DSH safety-review Agent plugin. It uses the `fast-safety` model role and
has no model-visible physical tools or robot principal. Host code supplies
compact authoritative `sensorEvidence`; the Agent's only tool is its terminal
ABI,
`safety_verdict({ auditId, verdict, reason, risk })`; `auditId` must equal the
active ClawSpine runId. Verdicts are `allow`, `block`, and `emergency`; Core's
independent SafetySupervisor owns the corresponding stop path.
