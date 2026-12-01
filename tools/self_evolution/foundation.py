"""Derive and publish an immutable Habitat foundation; never submit a job."""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import gzip
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import shutil
import tarfile
import tempfile

from tools.self_evolution.habitat_transport import remote


def sha(data):
    return hashlib.sha256(data).hexdigest()


def json_bytes(value):
    return (json.dumps(value, indent=2, sort_keys=True) + "\n").encode()


def safe_name(name):
    path = PurePosixPath(name)
    if path.is_absolute() or ".." in path.parts or not path.parts:
        raise ValueError(f"unsafe relative path: {name}")
    return str(path)


def archive_bytes(files):
    stream = io.BytesIO()
    with gzip.GzipFile(fileobj=stream, mode="wb", mtime=0) as compressed:
        with tarfile.open(fileobj=compressed, mode="w") as archive:
            for name, (data, mode) in sorted(files.items()):
                member = tarfile.TarInfo(safe_name(name))
                member.size, member.mode = len(data), mode
                archive.addfile(member, io.BytesIO(data))
    return stream.getvalue()


def build(base, repo, output, replacements, purpose, runtime_env=None):
    base, repo, output = map(lambda p: Path(p).resolve(), (base, repo, output))
    if output.exists():
        raise FileExistsError(f"foundation already exists: {output}")
    old_archive = (base / "source.tar.gz").read_bytes()
    expected = json.loads((base / "source-manifest.json").read_text())
    files = {}
    with tarfile.open(fileobj=io.BytesIO(old_archive), mode="r:gz") as archive:
        for member in archive:
            name = safe_name(member.name)
            if not member.isfile() or name in files:
                raise ValueError("foundation must contain unique ordinary files")
            files[name] = (archive.extractfile(member).read(), member.mode)
    if {name: sha(data) for name, (data, _) in files.items()} != expected:
        raise ValueError("base source manifest mismatch")
    changed = []
    for relative in dict.fromkeys(map(safe_name, replacements)):
        source = repo / relative
        if source.is_symlink() or not source.is_file() or not source.resolve().is_relative_to(repo):
            raise ValueError(f"replacement must be an ordinary repo file: {relative}")
        name = "native-source/source/" + relative
        data = source.read_bytes()
        before = sha(files[name][0]) if name in files else None
        files[name] = (data, source.stat().st_mode & 0o777)
        if before != sha(data):
            changed.append({"path": name, "before": before, "after": sha(data)})
    payload = archive_bytes(files)
    # The worker entry point is outside the source overlay too.
    bootstrap_name = "native-source/source/tools/self_evolution/habitat_bootstrap.py"
    bootstrap = (files[bootstrap_name][0] if "tools/self_evolution/habitat_bootstrap.py" in replacements
                 else (base / "bootstrap.py").read_bytes())
    runtime = json.loads((base / 'runtime.json').read_text())
    if runtime_env is not None:
        if not isinstance(runtime_env, dict) or any(not isinstance(k, str) or not isinstance(v, str)
                                                  for k, v in runtime_env.items()):
            raise ValueError('runtime_env must map environment names to string values')
        runtime['env'] = {**runtime['env'], **runtime_env}
    publication = {
        "source.tar.gz": payload,
        "source-manifest.json": json_bytes({name: sha(data) for name, (data, _) in files.items()}),
        "runtime.json": json_bytes(runtime) if runtime_env is not None else (base / "runtime.json").read_bytes(),
        "bootstrap.py": bootstrap,
        "revision.json": json_bytes({"archive_sha256": sha(payload), "base_archive_sha256": sha(old_archive),
                                      "base": str(base), "created_at": datetime.now(timezone.utc).isoformat(),
                                      "purpose": purpose, "changed": changed, "files": len(files),
                                      "runtime_env_overrides": runtime_env or {}}),
    }
    publication["publication.json"] = json_bytes({"files": {name: sha(data) for name, data in publication.items()}})
    output.parent.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=".foundation-", dir=output.parent))
    try:
        for name, data in publication.items():
            (staging / name).write_bytes(data)
        staging.rename(output)
    finally:
        if staging.exists():
            shutil.rmtree(staging)
    return {"foundation": str(output), "archive_sha256": sha(payload), "changed": changed}


def publish(foundation, remote_dir, host):
    foundation, target = Path(foundation), Path(remote_dir)
    if not target.is_absolute() or not str(target).startswith("/data/nas_ray/"):
        raise ValueError("remote-dir must be an absolute NAS path")
    receipt = json.loads((foundation / "publication.json").read_text())
    files = {name: ((foundation / safe_name(name)).read_bytes(), 0o600) for name in receipt["files"]}
    if {name: sha(data) for name, (data, _) in files.items()} != receipt["files"]:
        raise ValueError("local publication manifest mismatch")
    files["publication.json"] = ((foundation / "publication.json").read_bytes(), 0o600)
    payload = archive_bytes(files)
    code = f'''
import hashlib, io, json, os, pathlib, shutil, sys, tarfile, tempfile
os.umask(0o077)
target=pathlib.Path({str(target)!r}); data=sys.stdin.buffer.read()
assert hashlib.sha256(data).hexdigest()=={sha(payload)!r}, 'transfer hash mismatch'
expected={receipt['files']!r}
if target.exists():
 assert json.loads((target/'publication.json').read_text())['files']==expected, 'immutable publication differs'
else:
 target.parent.mkdir(parents=True,exist_ok=True)
 staging=pathlib.Path(tempfile.mkdtemp(prefix='.foundation-',dir=target.parent))
 try:
  with tarfile.open(fileobj=io.BytesIO(data),mode='r:gz') as archive:
   for m in archive.getmembers():
    assert m.isfile() and m.name in [*expected,'publication.json']
   archive.extractall(staging)
  for name,digest in expected.items():
   assert hashlib.sha256((staging/name).read_bytes()).hexdigest()==digest, 'published file hash mismatch'
  staging.rename(target)
 finally:
  if staging.exists(): shutil.rmtree(staging)
for name,digest in expected.items():
 assert hashlib.sha256((target/name).read_bytes()).hexdigest()==digest, 'remote file changed'
print(json.dumps({{'remote_dir':str(target),'files':len(expected),'source_sha256':expected['source.tar.gz']}}))
'''
    return json.loads(remote(host, code, payload=payload))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="mode", required=True)
    build_parser = sub.add_parser("build")
    for name in ("base", "repo", "output", "purpose"):
        build_parser.add_argument("--" + name, required=True)
    build_parser.add_argument("--replace", action="append", default=[])
    publish_parser = sub.add_parser("publish")
    publish_parser.add_argument("--foundation", required=True)
    publish_parser.add_argument("--remote-dir", required=True)
    publish_parser.add_argument("--host", default="dev_H100")
    args = vars(parser.parse_args())
    mode = args.pop("mode")
    if mode == "build":
        args["replacements"] = args.pop("replace")
    print(json.dumps((build if mode == "build" else publish)(**args), indent=2))


if __name__ == "__main__":
    main()
