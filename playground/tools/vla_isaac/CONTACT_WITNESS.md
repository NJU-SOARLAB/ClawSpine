# Physical contact witness (standalone, not Harness acceptance)

`docker/probe_vla_contacts.py` runs one bounded native GR00T episode in the
pinned Arena image. It preserves the native 50D mapping, WBC controller and
`ManipulationWitness` thresholds. Only the task's `success`, `time_out`, and
`object_dropped` auto-reset terms are removed; measured fall/drop and explicit
step/time bounds fail the run instead of resetting it. A model must release
the box itself. The runner never attaches, teleports or opens its fingers.

First use `--stand-only --max-steps 25` to check the actual box sensor, 17 exact
hand/bin filters and RGB/depth output without a VLA query. A passing stand
check is `contact-sensors-ready`, never a manipulation success.

## Sleeping and contact measurement

By default the official object sleeping configuration is preserved. Sleeping
can stop contact reports even while a box is resting inside a bin. NVIDIA
documents both [sleeping and per-object threshold control](https://docs.omniverse.nvidia.com/kit/docs/omni_physics/latest/dev_guide/simulation_control/simulation_control.html#sleeping)
and [suppression of reports for sleeping contact pairs](https://nvidia-omniverse.github.io/PhysX/physx/5.1.1/_build/physx/latest/struct_px_pair_flag.html).

For a **new, explicitly instrumented measurement condition**, pass:

```bash
PYTHONPATH=/checks-vla /isaac-sim/python.sh \
  /checks-vla/docker/probe_vla_contacts.py \
  --output-dir /output/contacts-full-new \
  --scene-readiness /output/arena-scene-readiness.json \
  --device cpu --max-steps 2000 --settle-steps 100 --capture-video \
  --remote-host 127.0.0.1 --remote-port 28555 \
  --disable-support-sleep
```

This opt-in sets **only** `brown_box` and `blue_sorting_bin`
`RigidBodyPropertiesCfg.sleep_threshold=0.0` before scene creation. It does not
change mass, friction, gravity, kinematic state, controller settings or witness
thresholds. The two bodies continue participating in real contact solving;
this costs additional CPU work and may expose residual physical jitter. It is
not an unchanged official baseline and must be reported as such. The flag is
never implicitly enabled.

The JSON records each body's original configured value, resolved source USD
value, schema fallback, effective original value, requested override and actual
spawned USD value. Absent configuration overrides are `null`; a resolved USD
value can come from the schema default, and the separate
`sourceUsdHasAuthoredSleepThreshold` flag distinguishes it from an authored
opinion. Actual effective values are checked on every
physical sample. No previous contact force is carried forward or manufactured.

## Evidence boundary

`physical-samples.jsonl` records actual per-physics-step force vectors,
positions, velocities, containment and attachment/gravity checks. Full box
footprint containment plus bin contact is required: the shallow bin is about
5 cm deep while the box is about 20 cm tall, so the entire box need not be
below the rim. The geometric criterion and tolerances are included in JSON.
Depth `.npy` files preserve genuinely invalid/infinite pixels.

After actual bin support and cleared hand forces are observed, the runner can
stop requesting model actions and hold the **current measured 43 joints**,
zero navigation, and the **last native pelvis-height/torso commands**. That
trigger is not a pass. The unchanged witness still requires continuous
grasp/carry evidence and at least 0.5 s of supported, released, low-motion
settling. No scripted release is permitted.

The initial `contacts-full-01` run remains incomplete: it proved a 17.6 cm
lift, 1.045 m continuous contact carry and a model release at 20.040 s, but all
settling conditions overlapped for only 85 ms. Bin force reports disappeared
after 20.550 s, consistent with documented sleeping behavior; they were not
filled in. A new opt-in run must earn its own passing evidence.

The subsequent fresh-container opt-in run on 2026-09-11 **passed** the unchanged
witness: 21 actual model queries, 0.152760 m lift, 1.235468 m uninterrupted
bilateral-contact carry, model release at control step 1039, then 36 measured
hold/settling steps. All 4,301 physics samples replay independently to the
same passing witness. At the final sample, both hand forces are zero, bin
support is 1.35045 N, box speed is 0.00889 m/s, robot linear/angular speeds
are 0.00334 m/s and 0.00944 rad/s, and maximum upper-joint speed is 0.02198 rad/s.
The actual box/bin sleep thresholds are recorded as zero at every sample.

Evidence: `/tmp/clawspine-vla-docker-20260911-JVejmb/clawspine-vla-physical.fGGUaJGS/`.
The default-sleep failure was not overwritten. The launcher returned PASS,
removed its exact owned containers, and left no policy listener/GPU allocation.

Use `physical-contacts.json` rather than Kit's exit code. A successful strict
witness can set `physicalDemoAccepted=true`, but `harnessAccepted` remains
false: this standalone probe does not prove Mission/HR admission, Core leases,
native user cancellation or end-to-end Harness cleanup.
