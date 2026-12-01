"""Preserve NVIDIA image Python-vendor deduplication links before pip upgrades.

The source must be the pristine, pinned Isaac image. Only Python source files
inside `_vendor` directories are copied; CUDA, USD, libraries and weights are
never altered. The restore can repair dangling vendor links in a derived image.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import stat


SCHEMA = "clawspine.isaac-python-vendor-snapshot.v1"


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def export_snapshot(source_root: Path, snapshot: Path) -> dict:
    source_root = source_root.resolve(strict=True)
    snapshot.mkdir(parents=True, exist_ok=False)
    files = []
    for directory, children, _ in os.walk(source_root, followlinks=False):
        vendor_names = [name for name in children if name == "_vendor"]
        for name in vendor_names:
            children.remove(name)
            vendor = Path(directory) / name
            if vendor.is_symlink():
                raise ValueError(f"Directory symlinks require an explicit package-level recipe: {vendor}")
            visited = set()
            for current, dirs, names in os.walk(vendor, followlinks=True):
                real_current = Path(current).resolve(strict=True)
                if real_current in visited:
                    dirs.clear()
                    continue
                visited.add(real_current)
                if not real_current.is_relative_to(source_root):
                    raise ValueError(f"Vendor directory escaped image root: {current}")
                if any((Path(current) / child).is_symlink() for child in dirs):
                    raise ValueError(f"Directory symlinks require an explicit package-level recipe: {current}")
                for filename in names:
                    path = Path(current) / filename
                    if path.suffix not in (".py", ".pyi"):
                        continue
                    resolved = path.resolve(strict=True)
                    if path == resolved:
                        continue
                    if not resolved.is_relative_to(source_root) or not resolved.is_file():
                        raise ValueError(f"Vendor source escaped image root or is not a file: {path}")
                    relative = path.relative_to(source_root)
                    data = resolved.read_bytes()
                    copied = snapshot / "files" / relative
                    copied.parent.mkdir(parents=True, exist_ok=True)
                    copied.write_bytes(data)
                    mode = stat.S_IMODE(resolved.stat().st_mode)
                    copied.chmod(mode)
                    files.append({
                        "path": str(relative), "originalTarget": str(resolved.relative_to(source_root)),
                        "bytes": len(data), "sha256": sha256(data), "mode": mode,
                    })
    manifest = {"schema": SCHEMA, "status": "verified", "files": files,
                "totalBytes": sum(record["bytes"] for record in files)}
    (snapshot / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    return manifest


def restore_snapshot(image_root: Path, snapshot: Path) -> dict:
    image_root = image_root.resolve(strict=True)
    manifest = json.loads((snapshot / "manifest.json").read_text())
    if manifest.get("schema") != SCHEMA or manifest.get("status") != "verified":
        raise ValueError("Invalid vendor snapshot manifest")
    prepared = []
    for record in manifest["files"]:
        relative = Path(record["path"])
        if relative.is_absolute() or ".." in relative.parts or "_vendor" not in relative.parts:
            raise ValueError("Invalid vendored source path")
        if relative.suffix not in (".py", ".pyi"):
            raise ValueError("Snapshot must not replace native libraries or non-Python assets")
        destination = image_root / relative
        if not destination.parent.resolve(strict=True).is_relative_to(image_root):
            raise ValueError("Vendor destination escaped image root")
        if destination.parent.resolve(strict=True) != destination.parent:
            raise ValueError("Vendor destination must not traverse a directory symlink")
        data = (snapshot / "files" / relative).read_bytes()
        if len(data) != record["bytes"] or sha256(data) != record["sha256"]:
            raise ValueError(f"Vendor snapshot checksum mismatch: {relative}")
        prepared.append((destination, data, record["mode"]))
    # Verify every snapshot entry before replacing any image files. Atomic
    # replacement removes a symlink itself, never writes through its target.
    for destination, data, mode in prepared:
        temporary = destination.with_name(destination.name + ".clawspine-vendor-tmp")
        with temporary.open("xb") as stream:
            stream.write(data)
        temporary.chmod(mode)
        os.replace(temporary, destination)
        if destination.is_symlink() or sha256(destination.read_bytes()) != sha256(data):
            raise RuntimeError(f"Vendor materialization failed: {destination}")
    return {"schema": SCHEMA, "status": "restored", "files": len(prepared),
            "totalBytes": manifest["totalBytes"]}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("export", "restore"))
    parser.add_argument("--image-root", type=Path, default=Path("/isaac-sim"))
    parser.add_argument("--snapshot", type=Path, required=True)
    args = parser.parse_args()
    if args.operation == "export":
        result = export_snapshot(args.image_root, args.snapshot)
        print(json.dumps({"schema": result["schema"], "status": result["status"],
                          "files": len(result["files"]), "totalBytes": result["totalBytes"]}))
    else:
        print(json.dumps(restore_snapshot(args.image_root, args.snapshot)))


if __name__ == "__main__":
    main()
