# RTX 4090 counterpart, 2026-09-23

Job **55888** on `baidu_bj_4090` measured **NVIDIA GeForce RTX 4090**, UUID
`GPU-a9e4fed0-ee75-0a06-1200-e59f4958f52e`, driver **570.195.03**. The same pinned
Habitat-Sim 0.3.3 runtime, GLB bytes, task start poses, protocols and navmeshes as
the earlier L20Z/H100 diagnostics were used. No camera, lighting, cache or
benchmark scoring changes were introduced.

The two previously failing R2R/RxR poses completed actual body admit → observe →
TURN_LEFT → observe → TURN_RIGHT → observe → STOP → finish, with both instances
released. All six images passed cheap triage and were visually inspected. **All
six PNGs are byte-identical to the healthy L20Z allocation's job 55877.** The R2R
scan has the same prominent black mesh gaps on both GPUs. The earlier
intermittent empty/striped images therefore cannot be attributed to every
H100/L20Z GPU; the suspect allocation remains an infrastructure issue.

This is an actor-free authoring diagnostic, not navigation success or native
DSH/model acceptance. Separate native burn-in can use the prepared Beijing
deployment. Job 55884 was stopped during an unnecessarily broad 30,795-file
consumer rehash and never reached rendering. Its replacement verified 31
critical runtime/scene files and 209 extracted source files, using the already
fully verified Beijing installation; that check completed promptly.

The reusable deployment is at
`/data/nas_ray/home/user/ClawSpineRepair4090_20260923`, accessed for file transfer
through `dev_A800`. The source foundation is `native-foundation`, source archive
SHA `7d845bc0036e3f16ecc123e680649912b2f39353fd768328b4d8466b7bbfae2d`.
Its runtime references the separately provisioned private credential files,
not embedded secret values. `four-unit-runtime-index.json` covers:

| Suite | DEV | Selection |
|---|---|---|
| R2R | `78a7167a6f84fcc6d47ad3bb` | `b55a550e205631df8592ba65` |
| RxR | `b44200657ead9fd3649cd7d1` | `d5b1c0e2fb89387cfdc73b64` |

Transferred native closure includes Python/Habitat, four scene assets and
semantic data, exact episode/protocol/navmesh inputs, Node/DSH archives, memory
code/dependencies, OpenCV, fastdtw and YOLOE. Existing files were preserved and
must match the manifest; credentials were provisioned separately. The native
bootstrap now honors the current job's optional deadline rather than an old
foundation deadline. Twenty targeted adapter/bootstrap/publication tests pass.

Local evidence root: `/home/user/develop/ClawSpineRepair4090_20260923`.
See `counterpart-verdict.json`, `gpu-comparison.json`, `remote-output`,
`four-unit-file-readback.json`, `DEPLOYMENT.md`, and the two terminal job receipts.
