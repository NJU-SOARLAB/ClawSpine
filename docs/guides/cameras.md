# Camera observations

The native G1 simulator provides real left/right head views and a separate
third-person observer. For routine perception use the default half-resolution
RGB; request full resolution only when detail matters.

| Request | Output |
| --- | --- |
| `read_camera({})` | Left RGB, 960×540 |
| `read_camera({eye:"right"})` | Right RGB, 960×540 |
| `read_camera({eye:"left", resolution:"full"})` | Left RGB, 1920×1080 |
| `read_depth({eye:"right"})` | Right depth view; exported metric depth grid 960×540 |
| `read_third_person({})` | Independent observer camera, sized by render-quality preset |

In Code Mode write `await tools.read_camera({})`; empty calls still need a JSON
object. Camera requests do not expand scene-information privileges.

The rig renders **native 1920×1080**, with **120° horizontal × approximately
88.5° vertical** FOV and a configurable 65 mm parallel-eye baseline. Pixels are
square (`fx=fy`); vertical FOV follows the aspect ratio. There is no extra raster,
crop or ISP compensation to force exactly 90° vertically. The default half RGB
and depth simply sample every second native pixel, with K divided by two.
Point clouds use native measured depth rays and renderer calibration.

Depth is renderer-measured image-plane distance in metres, not stereo matching
with realistic correspondence errors. Half-resolution requests reduce payload
size, not optical FOV or native GPU rendering cost. Logging remains compact by
default; dense sensor archives are a separate human setting.

Override optics before launch with `--camera-config /path/to/camera.json`:

```json
{
  "width": 1920,
  "height": 1080,
  "horizontalFovDeg": 120,
  "baselineM": 0.065
}
```

See [the real GPU and concurrent trial report](../benchmarks/parallel-rsi-20260915-report.md).
That dated report used the previous ISP implementation, not the simplified rig.
Detailed equations and platform tests are in
[the Playground camera guide](../../playground/tools/vla_isaac/STEREO_CAMERA.md). Changing this rig starts a
new observation configuration; old VLA or benchmark results do not automatically
transfer to it.
