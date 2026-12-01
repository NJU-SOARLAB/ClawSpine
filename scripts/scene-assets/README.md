# Scene resource cache (download, not runtime installation)

This CPU-only Python standard-library utility downloads pinned source archives,
real scene/robot assets and task-instance definitions. It does not import Isaac,
install packages, launch a GPU, change the existing Galileo stack, log into an
account, or download policy-training demonstrations.

```bash
cd /home/user/develop/ClawSpineDev/ClawSpine
python3 scripts/scene-assets/download.py download --background
python3 scripts/scene-assets/download.py status
python3 scripts/scene-assets/download.py verify
python3 test/scene-assets.test.py -v
```

Default cache: `/home/user/.cache/clawspine/scene-assets` (computed from the
current user's home on other machines). `status.json` records each component,
PID, progress, archive SHA256, extracted-byte inventory and runtime limitations.
`download.log` persists independently of terminal closure. Re-run the download
command to resume an interrupted transfer. There is one cache-wide lock and two
download workers; the default total cache budget is 120 GiB and at least 40 GiB
must remain free. Neither archives nor earlier partial files are automatically
deleted. A byte-budget stop is explicit, not a completed download.

## Acquired components

- BEHAVIOR-1K / OmniGibson source: stable `v3.9.2`, commit
  `b1979916ec1549b10a4e65e630bc6504a9af1b00`. No dependencies installed.
- OmniGibson robot assets `3.8.2`: 641,004,353 compressed bytes, pinned HF SHA256.
- 2026 BEHAVIOR task-instance ZIP: 108,543,852 compressed bytes. These JSON
  definitions alone are not renderable BEHAVIOR scenes.
- Arena source: `release/0.2.1` commit
  `8b4a3a47fc53de23e8205089d71109a2e2348acd`, a separate cache, not an update to
  the existing tested Galileo checkout.
- Lightwheel RoboCasa kitchen: one actual layout/style (`1/1`), including USD
  and textures. The first official API response pins its version UUID in
  `lightwheel-kitchen-layout1-style1.pin.json`; subsequent downloads request
  that exact UUID, not a silently changed scene. This is not all kitchen layouts,
  nor the entire Kitchen Benchmark task/object collection. Local asset presence
  does not mean G1 compatibility, action skills or simulator rendering are tested.

The discovery SDK wheel is retained under `bootstrap/`; it was inspected but
not installed. Its Apache-2.0 source license is not assumed to license the scene
artwork. The layout 1/style 1 archive supplied by the public development API
contains no separate license file. Keep the local cache; confirm asset-specific
rights before redistribution/commercial use. The downloader never uploads it.

## BEHAVIOR scene data: explicit user approval

The BEHAVIOR data license is separate from its source-code license. It requires
non-commercial academic research, use only within OmniGibson, and prohibits
extracting the protected assets outside OmniGibson, reverse engineering and
redistribution. The helper never auto-accepts terms or fetches the decryption key.
Without human approval, scene data are explicitly `blocked-user-license-approval`.

After the human has actually approved the linked terms and confirmed the intended
use, record that confirmation (do not put credentials in this option):

```bash
python3 scripts/scene-assets/download.py download --background \
  --behavior-license-approved \
  --behavior-approval-note 'Human confirmation of the linked terms and non-commercial academic research scope'
```

This adds the compatible `behavior-1k-assets-3.9.0.zip` (31,457,673,073 bytes;
SHA256 `09e9fce600f841dc611aa96c0b1b9f9074f56f0e67898b37b39bd00c38a0095e`).
Archive unpacking leaves the protected USD files encrypted; it is not export of
decrypted artwork. Status remains `downloaded-encrypted-not-runtime-ready`.
Runtime/key setup must use the official OmniGibson flow inside its own later
environment, after checking version compatibility. Never copy decrypted assets
into Arena. The 3.27 TB demonstrations dataset is deliberately out of scope.

## Official provenance

- [BEHAVIOR installation and stable version](https://behavior.stanford.edu/getting_started/installation.html)
- [BEHAVIOR dataset terms and compatible asset versions](https://github.com/StanfordVL/BEHAVIOR-1K/blob/v3.9.2/OmniGibson/omnigibson/utils/asset_utils.py)
- [Pinned BEHAVIOR archive repository](https://huggingface.co/datasets/behavior-1k/zipped-datasets/tree/9f0d57d465726976ed98138d3f8b8ca3e2186775)
- [Arena asset acquisition and public access](https://isaac-sim.github.io/IsaacLab-Arena/release/0.2.1/pages/advanced/assets_management.html)
- [Arena Lightwheel background loader](https://github.com/isaac-sim/IsaacLab-Arena/blob/8b4a3a47fc53de23e8205089d71109a2e2348acd/isaaclab_arena/assets/background_library.py)
- [Lightwheel SDK 1.0.3](https://pypi.org/project/lightwheel-sdk/1.0.3/)
