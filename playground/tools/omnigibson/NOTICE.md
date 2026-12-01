# Third-party source provenance

The native client and Homie dependencies originate in NVIDIA Isaac Lab Arena,
revision `aad4f25f44cc439c363c2b60f1fd170dfd10d2a5`, verified against image
`sha256:60c840ec37ba2763bfaa8d6d523179977c0565de6ab24b9ed0c27dea765a8d33`.
Apache-2.0 terms are preserved verbatim in both `LICENSE-ARENA.md` files.
The exact original Torch quaternion routine was extracted from Isaac Lab;
its license is preserved in `g1-adapter/LICENSE-ISAACLAB.txt`, and its original
copyright/SPDX header is retained in `g1_bridge/native_math.py`.

The two `source-manifest.json` files record original paths, source hashes,
vendored hashes and namespace/transport changes. The bridge's source reference
files are public source for equivalence testing, not robot policies or evaluation
answers. The copied shared ClawSpine transport and navigation extraction retain
their separate `runtime/og-body-source-manifest.json`.

This repository promotion does not include BEHAVIOR asset bytes, a dataset key,
OmniGibson/Isaac installed binaries, model weights or robot meshes. Their own
licenses/terms and the user's independently authorized installation still apply.
Source-code license inclusion does not grant access to those external assets.

`promotion-manifest.json` records changes made during this promotion separately
from the earlier private runtime and upstream-source provenance. Do not rewrite
historical run hashes or treat promotion-only changes as already GPU-tested.
