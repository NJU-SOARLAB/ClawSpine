# Documentation assets and provenance

| File | Origin and interpretation |
| --- | --- |
| `architecture.svg` | Repository-authored, editable vector diagram of the current native design. It is an explanation, not measured runtime evidence. |
| `gpu-stereo-left.png` | Unedited left-eye PNG from dedicated RTX 4090 job 49765, 2026-09-15. Measured delivered1920×1080/FOV120×89.9735; pre-task sensor acceptance, not task success. See the concurrent trial report. |
| `native-dashboard.png` | Unedited screenshot from the project's 2026-09-13 native DSH / Galileo development recording, `stage1-20260913.gnDFjh/part-2/video-08m26s.png`. It shows native trajectory and real first-/third-person views. The task was **not completed**; see the linked report below. |

The screenshot was inspected for visible authentication links and credentials
before inclusion; neither is shown. It retains the actual UI and tool feedback,
including the historical camera-pair warning and failed tool attempt. It predates
later camera/reset/settings improvements and is not proof of those changes.

[Full experiment interpretation](../demos/thin-rsi-stage1-report.md).

DeepSeek Harness UI/marks, the G1 robot geometry and simulator scene content are
third-party material used to illustrate the integration. Their original terms
continue to apply; inclusion of a screenshot does not relicense the depicted
software or assets. No third-party model checkpoint or scene bundle is embedded
in these documentation images.

The existing `dashboard/assets/` URDF/mesh directory remains a platform asset
input, not a restored standalone Web application. Scene download workflows keep
separate source/version/license manifests; consult those before redistribution.
