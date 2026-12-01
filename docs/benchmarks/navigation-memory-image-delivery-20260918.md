# Tiny memory image delivery repair — 2026-09-18

A Qwen R2R development trial in `navigation-local-frozen-v1` received an 11×8
JPEG crop from `search_objects`. The immediately following provider request
failed with `INVALID_REQUEST`: image height and width must both exceed ten
pixels. This is a measured input-format failure; it does not establish that the
trial would otherwise have succeeded.

The crop path is Evidence Atlas's retained JPEG → memory sidecar query → private
socket gateway → native remote memory plugin → attachment store. The sidecar's
query delivery boundary now pads images whose width or height is below 11,
using the same code for both tested models. It emits a separate lossless PNG in
the instance's `delivery-images/snapshot-N/` directory, retaining every original
decoded pixel at scale one on a neutral gray canvas. Normal images are returned
from their original paths with byte-identical content. Original snapshot crops,
packet IDs/paths, geometry, embeddings, snapshot versions and horizons remain
unchanged.

Canonical `image_delivery` metadata supplies each original relative path,
snapshot version, source/delivered dimensions, exact content rectangle, padding
color and scale. The existing socket gateway and both native adapters preserve
this metadata; the actor can map padded pixels back to the original crop. No
private host path is included. Attachment MIME type and dimensions describe the
actual delivered PNG.

Four focused Python checks cover the observed 11×8 JPEG, one-pixel and threshold
crops, alpha/pixel preservation, byte-identical normal PNG/JPEG delivery, and the
real sidecar query/socket boundary for both models. All 24 memory Python checks
and seven native adapter checks pass, including a Unix-socket round trip through
the remote plugin and its rendered metadata. No simulator or model was called.

This change exists only in the independent workspace's unfrozen memory source.
It is a future shared observation-delivery revision. B0 and P3 frozen releases,
running jobs and historical results were not changed. Before scoring it, freeze
a new observation condition and run a matching baseline/control and candidate
under that same condition; improvements cannot be credited to the P3 prompt or
retroactively applied to the failed trial. The original failed trial remains in
the denominator.

Source and evidence audit: `control/memory/tiny-image-a1/` in the independent
Navigation72h workspace. The crop pixels and native task contents stay private.
