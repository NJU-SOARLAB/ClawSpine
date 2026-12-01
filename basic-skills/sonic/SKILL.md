---
name: sonic
description: Use an installed NVIDIA GEAR SONIC whole-body controller for robot movement.
---

# SONIC

Check `list_basic_skills` and `read_whole_body_state` for the running controller,
supported joints, units, posture inputs and timing. Availability is deployment-specific.

On a SONIC deployment, the normal `execute_whole_body`, `execute_navigation` and
`execute_low_reflex` tools route movement through SONIC. The local controller runs
the learned policy at its control rate and reports actual robot measurements.
The 29 body joints, including arms and waist, follow reference motion through the
SONIC encoder/decoder. Requested arm angles are reference inputs rather than direct
overrides of the decoder output. The 14 hand joints use the G1 finger actuators.
Named upper-body joint references, body-frame velocity and supported posture fields
use the same public tool contract. Read the live contract before supplying targets.

You may choose movement commands directly, write a reusable Low Reflex, or use another
available policy for proposals. No particular use of this library is required.
Inferences and requested targets alone do not establish physical task completion.
