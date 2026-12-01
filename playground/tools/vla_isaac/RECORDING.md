# Authentic DSH + camera task recordings

`record_dsh_window.mjs` records an explicitly selected **actual X11 window**
using CPU ffmpeg. It does not create a transcript, synthesize a browser page,
drive a Mission, alter the robot, or decide whether an episode passed.

Before recording, use the supported browser/desktop interface to open the real
DSH Mission conversation and its native split Robot Dashboard. Confirm that the
G1-head and Isaac-scene image panels are both visible and refreshing. The
`third-person` image must come from the actual simulator camera, not the URDF
kinematic preview. Keep API keys, settings panels, and unrelated user windows
outside the selected recording window.

Identify that window's exact nonzero X11 window ID using the desktop selection
workflow. The helper intentionally refuses `window-id=0`, remote X servers,
desktop-wide defaults, duplicate options, and an existing output directory.
The parent artifact directory must already exist. Replace the sample ID and
path below with the selected DSH window and a fresh per-task location:

```bash
cd /home/user/develop/ClawSpineDev/ClawSpinePlayground
node tools/vla_isaac/record_dsh_window.mjs \
  --window-id 0x123456 --display :1 --task-id task-01 \
  --output /tmp/arena-acceptance/task-01-recording --duration 900 --fps 15
```

Record from before submitting the natural-language user instruction through
the final measured receipt and visible Mission response. Send SIGINT or SIGTERM
to the **helper PID printed at startup** to finalize that recording; this does
not stop the robot. The explicit duration is a hard recording bound, not a
robot execution timeout. A native robot Stop remains a separate action.

An automated runner must wait for the stdout line beginning
`CLAWSPINE_WINDOW_RECORDING_READY ` before submitting the scored instruction.
Its JSON carries `taskId`, `windowId`, `firstEncoderProgressAtMs` and a positive
`framesEncoded`. It is emitted once, only after those actual encoder observations
are persisted in `recording.json`; initial and final report writes are serialized.
This establishes encoder readiness, **not** that the right application or both
cameras are visible. A separate inspected screenshot and its timestamp/hash
must establish the selected window's native conversation and two camera panels.

Outputs are `dsh-live.mp4`, `ffmpeg.log`, and `recording.json`. Fragmented MP4
reduces loss on interruption. A recording is marked `recorded` only after the
encoder reports completion, at least one frame was encoded, and ffprobe finds a
positive-duration video stream. Missing display, closed window, encoder failure,
or forced termination remain failures. Process/progress wall-clock timestamps
are labelled as such and are not misrepresented as exact first-frame timestamps.

For every task, retain its own natural-language prompt, native DSH Session and
Trajectory events, actual `episodeId`/HR invocation IDs, camera frame index,
physical witness, Core resource-release receipt, and the original recording.
The separate camera archive uses measured wall time and simulator time; inference
pauses must remain visible as held frames. A simulator-speed preview is useful
but must be explicitly labelled and never spliced into a wall-time DSH recording
as though it were simultaneous.

Video success is not task success: the recorder always leaves
`physicalDemoAccepted=false` and `harnessAccepted=false` in its own report.
Only the separate acceptance evaluator may establish those claims. Keep all ten
predeclared task attempts, including failed attempts, in the denominator and
deliver a video for every attempt.

Host-only argument and encoder-boundary tests (no browser or simulator launched):

```bash
node --test tools/vla_isaac/test_record_dsh_window.mjs
```
