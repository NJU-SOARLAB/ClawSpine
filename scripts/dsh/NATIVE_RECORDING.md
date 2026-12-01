# Native DSH window recording

`native-window-recording.mjs` is outer experiment infrastructure, not an Agent
or a transcript renderer. It starts a fresh local Chrome profile on an owned
Xvfb display, opens the actual DSH page on port **8889**, and records only that
Chrome X11 window using the existing Playground `record_dsh_window.mjs` encoder.
An isolated deployment on another port must explicitly pass its exact origin
through `allowedOrigins`; RoboDojo uses port 8891 by default.
CPU H.264 avoids taking simulation GPU memory. No audio or other desktop is captured.

For current native root-entry checks, omit `sessionId` and `robotId`: the Host
directory provides the default binding. `openRoot()` and `reload()` exercise the
actual clean root. Remote browser tests must explicitly provide the selected
deployment `allowedOrigins`; loopback remains the helper's default. These are
owned test windows, not another user browser profile. Startup now prints native
first-auth URLs for humans; do not copy those tokens into public reports.

```js
import { startNativeDshWindow } from './native-window-recording.mjs';

// launchUrl is read privately from the current DSH run; never log it.
const window = await startNativeDshWindow({
  launchUrl, sessionId, robotId: 'g1-sim',
  output: '/absolute/new/experiment/browser',
});
try {
  // Wait for the real Session and both decoded camera images; visually inspect
  // this actual screenshot before task dispatch. Do not claim blank-page probes
  // validate the native app or simulation.
  const state = await window.inspect();
  const screenshotPath = await window.screenshot('before-task.png');
  await window.startRecording({ taskId: 'rsi-box-transfer', durationS: 2100, fps: 15 });
  // Dispatch the one native user task now. Start the outer 1800s task clock at
  // dispatch, independently of encoder progress. The separate 2100s video cap
  // includes setup and final stopping; it does not extend the 1800s task budget.
  // The helper never dispatches a task, calls a robot tool or judges success.
  await runBoundedNativeTask();
  await window.screenshot('after-task.png');
  const measuredRecording = await window.stopRecording();
} finally {
  await window.close();
}
```

The namespaced fragment selects an **existing** native Session and a telemetry
robot for presentation. It does not manufacture an HR, roster, turn, workspace,
execution permission or model identity. Existing human session selection wins.
DSH owns Chat/Trajectory, scrolling, and the right sidebar; the ClawSpine tab is
the same live Dashboard available to a human user. `clickVisibleButton(label)`
can select a uniquely labeled native Chat/Trajectory tab without altering content.

`inspect()` reads only visible DOM camera/layout metadata, not cookies, app
stores, settings or account information. The authenticated URL is passed over
the owned browser connection, not in process arguments or reports. The encoder
starts only after a positive persisted frame count, and the report includes
measured duration/dimensions. Inspect real native UI before publishing a video:
raw model/tool output may itself contain sensitive data, so no recording helper
can promise that arbitrary future tool output is safe to publish.

The caller must run `close()` in its cleanup path, after stopping the robot via
the normal experiment service. It finalizes the encoder and stops only the
helper-owned process groups, then removes its temporary browser profile. Video,
screenshots and reports remain. No current user browser profile is touched.

This local testing surface is a fallback after the in-app Browser connection
failed during this experiment. It is not a replacement webpage or a reconstructed
video. `about:blank` is supported solely for short, explicitly labeled CPU
recorder component checks. The checked probe encoded a real 2560×1440 window;
that result alone is not DSH UI, camera, task or robot acceptance.
