# SONIC controller in the unified G1 backend

Select `--controller sonic --sonic-model-dir /sonic-models` before creating the
environment. Homie V2 remains the default. The directory is an external,
read-only `gear_sonic_deploy` model installation containing:

- `policy/release/model_encoder.onnx`
- `policy/release/model_decoder.onnx`
- `planner/target_vel/V2/planner_sonic.onnx`

`vla_isaac/sonic_controller.py` implements the released model tensor layouts
using CPU ONNX Runtime. `docker/sonic_action.py` connects that controller to the
existing Arena G1 articulation and action manager. The simulator still has
43 measured joints, including its 14 hand joints, and accepts the existing
50-dimensional joint/velocity/posture action.

The native velocity planner supplies the body reference motion. Absolute arm
and waist requests replace those motion-reference channels before G1-mode
encoding. The SONIC decoder produces all 29 body-joint actuator targets. Hand
targets use the existing hand position actuators. These are robot reference
interfaces, without object-specific behavior, IK, grasp scripts or VLA action
conversion. Upper-reference tracking must be checked from actual measurements.

Controller selection configures SONIC's published body PD gains and initial
joint pose before spawn. The robot USD, masses, existing torque limits,
armature, contacts and finger actuators are retained. There is no suspension,
root pose write, attachment or scene-joint actuation. Policy checkpoints and
their SHA-256 hashes appear in `description.policy.controllerModel`; measured
samples include cumulative `measurements.controllerInferenceCounts`.

CPU tests:

```bash
python3 -m unittest discover -s docker -p test_sonic_controller.py -v
```

To include real release inference, set `SONIC_MODEL_DIR` to the directory above
and run in the pinned Arena runtime with ONNX Runtime installed. The test uses
actual encoder, decoder and planner outputs but does not run physics. Supported
standing, navigation, manipulation and task completion need separate measured
trials in the chosen scene. A failure of the backend's supported-standing
preflight must be retained as a controller integration failure.
