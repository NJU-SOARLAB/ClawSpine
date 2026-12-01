"""Expose Isaac's bundled CUDA headers/libs in a conventional read-only view.

cuda.pathfinder searches site-packages and CUDA_HOME. Isaac stores its pinned
Torch dependencies in a pip_prebundle that is on sys.path but not site-packages.
Symlink the existing files without upgrading/replacing any bundled dependency.
"""
import argparse
import hashlib
import json
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=Path("/isaac-sim/exts/omni.isaac.ml_archive/pip_prebundle/nvidia"))
    parser.add_argument("--output", type=Path, default=Path("/opt/robodojo-cuda"))
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=False)
    records = []
    for package in sorted(args.source.iterdir()):
        if not package.is_dir():
            continue
        for kind, dest in (("include", "include"), ("lib", "lib64")):
            directory = package / kind
            if not directory.is_dir():
                continue
            for file in sorted(directory.rglob("*")):
                if not file.is_file() or file.suffix in (".py", ".pyc"):
                    continue
                relative = file.relative_to(directory)
                target = args.output / dest / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                if target.exists():
                    if hashlib.sha256(target.read_bytes()).digest() != hashlib.sha256(file.read_bytes()).digest():
                        raise RuntimeError(f"CUDA view collision: {target} versus {file}")
                    continue
                target.symlink_to(file)
                records.append({"path": str(target.relative_to(args.output)), "source": str(file)})
    for required in ("include/nvrtc.h", "include/cuda_runtime.h", "lib64/libcudart.so.12", "lib64/libnvrtc.so.12"):
        if not (args.output / required).is_file():
            raise RuntimeError(f"Missing bundled CUDA file: {required}")
    (args.output / "manifest.json").write_text(json.dumps({"source": str(args.source), "files": records}, indent=2) + "\n")


if __name__ == "__main__":
    main()
