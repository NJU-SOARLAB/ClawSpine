---
name: pi05
description: Query the unmodified Physical Intelligence π0.5 base vision-language-action model.
---

# π0.5 base

`list_basic_skills` reports the inference backend and its actual model metadata.
The checkpoint is official `pi05_base`, with no additional task-specific training.
Use of this policy is optional.

`pi05_infer` accepts a text `prompt`, a 32-number `state`, and an `images` object.
Image slot names are `base_0_rgb`, `left_wrist_0_rgb`, `right_wrist_0_rgb`.
For each desired slot, explicitly select a permitted camera using
`{tool: "read_camera", args: {eye: "left", resolution: "half"}}`,
`{tool: "read_camera", args: {eye: "right", resolution: "half"}}`, or
`{tool: "read_third_person", args: {}}`. These are choices of camera source,
not statements that a head camera is physically a wrist camera. Omitted slots are
masked out. At least one image is required. Inputs follow the policy's raw normalized
state/action convention; inspect the backend metadata and available statistics.

The service performs the official model preprocessing and inference. The returned
50×32 raw action chunk is saved to a JSON file under `basic-skills/outputs/`; the
tool returns its path, shape, capture metadata and inference metadata. It does not
send joint commands. Dimensions are model coordinates, not named robot joints.
Decide whether and how to use the result with the available robot interfaces.
Checkpoint statistics are pretraining assets; they do not certify units or joint
semantics for the currently loaded robot.
