# Renderer and candidate delivery repair, 2026-09-23

Candidate delivery now publishes through a verified, fsynced staging directory
and atomic rename. The scheduled consumer verifies every candidate file and every
extracted foundation source against the publication manifest. Historical empty
prompt evidence is preserved. The same 903-byte prompt reached actual scheduled
GPU consumers with SHA `60524c1b00b13859383c08016dd350d9438b0ab3e98e884ade248608ed75ea05`.
The historical truncating writer is not established; this repairs publication
atomicity and detects subsequent corruption rather than claiming that writer was found.

Black RGB is **not repaired across the cluster**. Actor-free diagnostics narrowed
the failure to the native Habitat renderer/allocation, outside the ClawSpine
wrapper. Jobs 55851, 55856, 55860 and 55866 reproduced black/striped frames on
`GPU-5cdaa8c6-afe9-d0c7-c7f4-0703d53012b3`. Job 55864 failed before rendering due
to the diagnostic's list-versus-Magnum-vector API error; its record is retained.
Both GPUs report NVIDIA L20Z, driver 580.105.08, on `aliyun_sh_h100`; the historical
user-confirmed H100 label is separate from the driver's reported name.

Native RGBA, immediate draw/read, raw `glReadPixels`, and a fresh image view agreed
on final bad frames. Flat/unlit materials, culling/camera diagnostic changes,
identical-hash node-local assets, and native Habitat without the benchmark
adapter did not reliably recover the suspect allocation. All 271 embedded JPEG
textures decoded. GPU validation recorded initialization errors for invalid
texture dimensions/format; these errors also occurred on successful captures,
so they are not an established single cause.

Jobs 55869 and 55875 used `GPU-2780be72-e4d6-26e8-2699-4992215fee9d` and returned
stable structured frames. All eight cache/thread-setting combinations across
the two poses in 55875 passed cheap image triage, including enabled settings.
Therefore no cache-disable or scene/camera change was shipped as a repair.

Job 55877, on the latter UUID with both driver variables **unset**, exercised
the actual `EpisodeBridge` admit → observe → turn left → observe → turn right →
observe → STOP → finish methods. Both instances released; all six frames were
structured. Outer visual inspection confirms a stair scene for RxR and a couch
scene for R2R; the latter still has substantial black scan gaps. These are
unscored authoring diagnostics, without an actor or model calls, and are not
navigation success or new native DSH smoke approval.

`collect_native` now projects retained `UNRECOVERABLE` acquisition evidence as
`GPU_RENDERER_UNUSABLE`, including GPU identity, GL context, sensor triage, owner
and required infrastructure action. The result is `external_blocked` with
`waiting_external`, preserving the structured result through a successful carrier
exit instead of overwriting it with a generic process-exit failure. It does not declare hardware defective.
Five retained real failure records were replayed through this projection.
The 18 targeted adapter/publication/probe tests pass.

No user-job node/GPU UUID placement field was found in md-ak 2.3.0; its node
selectors belong to server cluster configuration. Training-platform Infra must
inspect the suspect allocation and provide supported isolation or placement.
No shared GPU reset, global cordon, or other-user job change was performed.

All eight jobs are terminal (seven SUCCEEDED, one FAILED), and completed probes
closed their environment/process groups. Evidence root:
`/home/user/develop/ClawSpineRepair20260923`.
Key files: `gpu-instance-findings.json`, `final-job-release.json`,
`renderer-error-replay.json`, `texture-file-inspection.json`, and each diagnostic's
`remote-output` with original images and consumer receipts.

Final immutable source publication: `foundation-repair-final-r3`, archive SHA
`d06ee0f315668d6a4b790604589bf6d11e3bcc0decb3279d9564df6067a69370`.
Actual GPU consumers verified the preceding diagnostic foundations; the final
error-projection/default-scope changes have CPU and retained-record validation,
not another GPU execution. Existing formal conditions/results are unchanged.

Root integration found and repaired a second carrier boundary: worker CLI now
returns exit0 for an explicit external_blocked result, so md-ak does not replace
it with SCHEDULER_FAILED. A real nested CLI regression verifies this behavior.
Superseding immutable publication `foundation-repair-final-r4`, archive SHA
`51611fda4f9360d79da53ce580aca2d2ba865b8f9656a34e7900b01bf3e3639e`; no additional GPU
run for this reporting-only correction.
