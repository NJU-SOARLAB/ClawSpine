#!/usr/bin/env python3
"""Seal/verify a quiescent payload on shared storage. No SSH, copying or job launch.

The manifest is published last, exclusively. It is a handoff receipt, not an
atomic filesystem snapshot, access-control boundary or semantic success judge.
Symlink targets are recorded, never followed; external target bytes are not covered.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import socket
import stat
import sys
import tempfile

SCHEMA = "clawspine.nas-handoff.v1"


def inventory(root):
    root = Path(root).resolve(strict=True)
    if not root.is_dir():
        raise ValueError("Payload root must be a directory")
    entries = []

    def visit(directory):
        for path in sorted(directory.iterdir()):
            info = path.lstat()
            row = {"path": path.relative_to(root).as_posix()}
            if stat.S_ISLNK(info.st_mode):
                row.update(kind="symlink", target=os.readlink(path))
            elif stat.S_ISDIR(info.st_mode):
                row.update(kind="directory")
                entries.append(row)
                visit(path)
                continue
            elif stat.S_ISREG(info.st_mode):
                digest = hashlib.sha256()
                # Do not follow a link swapped in after lstat.
                fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
                with os.fdopen(fd, "rb") as stream:
                    before = os.fstat(stream.fileno())
                    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                        digest.update(chunk)
                    after = os.fstat(stream.fileno())
                signature = lambda value: (value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns, value.st_ctime_ns)
                if signature(info) != signature(before) or signature(before) != signature(after) or signature(after) != signature(path.lstat()):
                    raise ValueError("Payload changed while hashing; stop the producer and seal a new version")
                row.update(kind="file", bytes=info.st_size, sha256=digest.hexdigest(), executable=bool(info.st_mode & 0o111))
            else:
                raise ValueError("Payload contains a special file; select ordinary artifacts instead")
            entries.append(row)

    visit(root)
    return entries


def summary(root, data, entries):
    return {"manifestSha256": hashlib.sha256(data).hexdigest(), "entries": len(entries),
            "bytes": sum(row.get("bytes", 0) for row in entries),
            "symlinks": sum(row["kind"] == "symlink" for row in entries),
            "observer": {"host": socket.gethostname(), "root": str(Path(root).resolve())}}


def seal(root, manifest):
    root = Path(root).resolve(strict=True)
    manifest = Path(manifest).absolute()
    if manifest.resolve().is_relative_to(root):
        raise ValueError("Keep the manifest outside the payload directory")
    if os.path.lexists(manifest):
        raise FileExistsError("Handoff already exists; use a new payload/version")
    entries = inventory(root)
    data = (json.dumps({"schema": SCHEMA, "entries": entries}, ensure_ascii=False, indent=2) + "\n").encode()
    descriptor, temporary = tempfile.mkstemp(prefix=".nas-handoff-", dir=manifest.parent)
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        # Atomic no-replace publication on the same filesystem. No fallback to
        # a partial ready marker if a backend does not support this operation.
        os.link(temporary, manifest)
    finally:
        os.unlink(temporary)
    return {"sealed": True, **summary(root, data, entries)}


def verify(root, manifest):
    data = Path(manifest).read_bytes()
    value = json.loads(data)
    if not isinstance(value, dict) or value.get("schema") != SCHEMA or not isinstance(value.get("entries"), list):
        raise ValueError("Unsupported handoff manifest")
    actual = inventory(root)
    # Compare inventories rather than opening paths from a supplied manifest.
    # Missing, additional, modified and retargeted files all remain visible.
    if actual != value["entries"]:
        raise ValueError("Payload differs from the sealed handoff")
    return {"verified": True, **summary(root, data, actual)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("seal", "verify"))
    parser.add_argument("payload")
    parser.add_argument("manifest")
    args = parser.parse_args()
    try:
        result = (seal if args.operation == "seal" else verify)(args.payload, args.manifest)
    except (OSError, ValueError):
        print("NAS handoff failed: check quiescent payload, complete manifest, paths and permissions; no payload content is printed.", file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
