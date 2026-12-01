#!/usr/bin/env python3
"""Outer RoboDojo benchmark tooling. Does not impersonate a robot Mission Agent."""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

HERE = Path(__file__).resolve().parent
PIN = json.loads((HERE / "upstream.json").read_text())
DEFAULT_CACHE = Path.home() / ".cache/clawspine/robodojo"


def save(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n")
    temporary.replace(path)


def request(url):
    for attempt in range(3):
        try:
            return urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "ClawSpine-RoboDojo/1"}), timeout=20)
        except (urllib.error.URLError, TimeoutError):
            if attempt == 2:
                raise
            time.sleep(1)


def git_blob_sha(data):
    return hashlib.sha1(b"blob " + str(len(data)).encode() + b"\0" + data).hexdigest()


def file_sha256(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        while chunk := stream.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def safe_relative(name):
    path = PurePosixPath(name)
    if path.is_absolute() or ".." in path.parts or not path.parts:
        raise ValueError(f"Unsafe source path: {name}")
    return path


def source_path(cache):
    return Path(cache) / ("RoboDojo-" + PIN["revision"][:12])


def fetch_source(spec, destination, prefixes=None):
    """Fetch an immutable Git tree, checking Git blob IDs, without policy weights."""
    destination = Path(destination)
    print(f"Fetching {spec['repository']} @ {spec['revision']}", file=sys.stderr, flush=True)
    with request(f"https://api.github.com/repos/{spec['repository']}/git/trees/{spec['revision']}?recursive=1") as response:
        tree = json.load(response)
    if tree.get("truncated"):
        raise RuntimeError("Truncated upstream source tree")
    rows = [r for r in tree["tree"] if r["type"] == "blob" and
            (prefixes is None or any(r["path"] == p or r["path"].startswith(p + "/") for p in prefixes))]
    if not rows:
        raise RuntimeError("Empty upstream source tree")
    print(f"Verifying/downloading {len(rows)} source files", file=sys.stderr, flush=True)
    # Source-only checkouts deliberately exclude submodules until separately fetched.
    def fetch(row):
        path = destination / safe_relative(row["path"])
        if row["mode"] not in ("100644", "100755"):
            raise ValueError(f"Unsupported upstream source mode: {row['path']}")
        if path.exists():
            data = path.read_bytes()
            if git_blob_sha(data) != row["sha"]:
                raise RuntimeError(f"Existing source changed: {path}")
        else:
            with request(f"https://raw.githubusercontent.com/{spec['repository']}/{spec['revision']}/{row['path']}") as response:
                data = response.read()
            if git_blob_sha(data) != row["sha"]:
                raise RuntimeError(f"Source digest mismatch: {row['path']}")
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
            if row["mode"] == "100755":
                path.chmod(0o755)
        return {"path": row["path"], "gitBlob": row["sha"], "sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data)}
    with ThreadPoolExecutor(max_workers=8) as pool:
        files = list(pool.map(fetch, rows))
    save(destination / ".clawspine-source.json", {**spec, "files": files, "selectedPrefixes": prefixes})
    return files


def setup(cache):
    root = source_path(cache)
    main_files = fetch_source({k: PIN[k] for k in ("repository", "revision")}, root)
    protocol_files = fetch_source(PIN["xpolicylab"], root / "XPolicyLab",
                                 ["client_server", "utils", "policy/__init__.py", "policy/demo_policy", "LICENSE", "README.md"])
    return {"source": str(root), "sourceFiles": len(main_files), "protocolFiles": len(protocol_files),
            "simulatorLaunched": False, "assetsDownloaded": False}


def verify_source(root):
    for directory, spec in ((root, PIN), (root / "XPolicyLab", PIN["xpolicylab"])):
        manifest = json.loads((directory / ".clawspine-source.json").read_text())
        if manifest["revision"] != spec["revision"]:
            raise RuntimeError(f"Wrong source revision: {directory}")
        for row in manifest["files"]:
            if hashlib.sha256((directory / safe_relative(row["path"])).read_bytes()).hexdigest() != row["sha256"]:
                raise RuntimeError(f"Source changed: {row['path']}")


def runtime_sources(cache):
    root = source_path(cache)
    verify_source(root)
    reports = []
    for key, name in (("isaaclab", "IsaacLab"), ("curobo", "curobo")):
        spec = PIN[key]
        destination = root / "third_party" / name
        marker = destination / ".clawspine-source.json"
        if marker.exists():
            reports.append(json.loads(marker.read_text()))
            continue
        if destination.exists() and any(destination.iterdir()):
            raise RuntimeError(f"Unverified runtime source directory already exists: {destination}")
        print(f"Downloading runtime source: {name} @ {spec['revision']}", file=sys.stderr, flush=True)
        destination.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="robodojo-source-", dir=cache) as temporary:
            archive = Path(temporary) / "source.tar.gz"
            with request(f"https://codeload.github.com/{spec['repository']}/tar.gz/{spec['revision']}") as response, archive.open("wb") as stream:
                shutil.copyfileobj(response, stream)
            digest = hashlib.sha256(archive.read_bytes()).hexdigest()
            if digest != spec["archiveSha256"]:
                raise RuntimeError(f"Runtime archive digest mismatch: {name}")
            files = []
            with tarfile.open(archive) as tar:
                for member in tar:
                    if not member.isfile():
                        if member.isdir():
                            continue
                        raise RuntimeError(f"Unsupported source archive entry: {member.name}")
                    relative = PurePosixPath(member.name).parts[1:]
                    path = destination / safe_relative(str(PurePosixPath(*relative)))
                    data = tar.extractfile(member).read()
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(data)
                    path.chmod(member.mode & 0o777)
                    files.append({"path": str(PurePosixPath(*relative)), "sha256": hashlib.sha256(data).hexdigest()})
            report = {**spec, "archiveSha256": digest, "files": files}
            save(marker, report)
            reports.append(report)
    return {"runtimeSources": [{k: v for k, v in r.items() if k != "files"} for r in reports]}


def inventory(root):
    verify_source(root)
    result = subprocess.run([sys.executable, str(root / "scripts/internal/task_inventory.py"), "--format", "json", "--check"],
                            check=True, capture_output=True, text=True, cwd=root)
    value = json.loads(result.stdout)
    tasks = value["tasks"]
    return {"revision": PIN["revision"], "canonicalTasks": sum(t["variant"] == "standard" for t in tasks),
            "runnableConfigurations": value["counts"]["runnable"], "embodiment": PIN["embodiment"],
            "dimensions": {d: sum(t["dimension"] == d and t["variant"] == "standard" for t in tasks)
                           for d in sorted({t["dimension"] for t in tasks})}, "tasks": tasks}


def asset_tree(prefix):
    spec = PIN["assets"]
    url = f"https://huggingface.co/api/datasets/{spec['repository']}/tree/{spec['revision']}/{prefix}?recursive=true&limit=1000"
    rows = []
    while url:
        with request(url) as response:
            rows.extend(r for r in json.load(response) if r["type"] == "file")
            link = response.headers.get("Link", "")
        url = next((item.split("<", 1)[1].split(">", 1)[0] for item in link.split(",") if 'rel="next"' in item), None)
    return rows


def fetch_assets(cache, full=False, mirror="huggingface"):
    """Download the smoke closure or complete Assets tree; never training data."""
    root = source_path(cache)
    verify_source(root)
    prefixes = ["Assets/Robots/x5", "Assets/Object/RoboDojo/Rigid/bowl/00010",
                "Assets/Object/RoboDojo/Geometry/camera_stand/00000", "Assets/Room/Simple_Room_nolight",
                "Assets/Material/material_0122", "Assets/Material/material_0564", "Assets/Sensor"]
    if full:
        prefixes = [f"Assets/{part}" for part in ("Robots", "Object", "Room", "Material", "Sensor", "Background", "Eval_Layout", "Traj")]
    print("Reading pinned asset inventory", file=sys.stderr, flush=True)
    plan_path = root / ".clawspine-full-asset-plan.json"
    if full and plan_path.exists():
        plan = json.loads(plan_path.read_text())
        if plan["revision"] != PIN["assets"]["revision"]:
            raise ValueError("Cached asset plan revision mismatch")
        rows = plan["files"]
    else:
        with ThreadPoolExecutor(max_workers=6) as pool:
            rows = [r for group in pool.map(asset_tree, prefixes) for r in group]
    for directory, target in (() if full else (("Assets/Background", "brown_photostudio_02_4k.hdr"),
                              ("Assets/Eval_Layout/RoboDojo/arx_x5/0", "stack_bowls_0.json"))):
        rows.extend(r for r in asset_tree(directory) if PurePosixPath(r["path"]).name == target)
    if not any(r["path"] == PIN["smokeLayout"] for r in rows):
        raise RuntimeError("Official smoke layout not found")
    total = sum(r["size"] for r in rows)
    if not full and total > 2 * 1024**3:
        raise RuntimeError(f"Smoke assets exceed the 2 GiB budget: {total}")
    missing_bytes = sum(r["size"] for r in rows if not (root / r["path"]).exists())
    if shutil.disk_usage(cache).free < missing_bytes * (2 if full else 1) + 2 * 1024**3:
        raise RuntimeError("Insufficient space for asset payloads/cache plus 2 GiB reserve")
    save(root / (".clawspine-full-asset-plan.json" if full else ".clawspine-smoke-asset-plan.json"),
         {**PIN["assets"], "files": rows, "bytes": total, "missingBytes": missing_bytes})
    print(f"Downloading/verifying {len(rows)} assets; {total / 1024**3:.2f} GiB total, {missing_bytes / 1024**3:.2f} GiB missing", file=sys.stderr, flush=True)
    if full:
        # Native LFS batches thousands of tiny layout requests. Keep payloads in
        # one external cache; link only after independent hash verification.
        asset_git = Path(cache) / "assets-git"
        if not (asset_git / ".git").exists():
            env = {**os.environ, "GIT_LFS_SKIP_SMUDGE": "1"}
            subprocess.run(["git", "clone", "--no-checkout", "--depth", "1",
                            f"https://huggingface.co/datasets/{PIN['assets']['repository']}", str(asset_git)], check=True, env=env)
        revision = PIN["assets"]["revision"]
        if subprocess.run(["git", "-C", str(asset_git), "cat-file", "-e", revision], capture_output=True).returncode:
            subprocess.run(["git", "-C", str(asset_git), "fetch", "--depth", "1", "origin", revision], check=True)
        if mirror == "modelscope":
            mirror_assets(rows, asset_git, working_root=root)
        else:
            subprocess.run(["git", "-C", str(asset_git), "-c", "lfs.concurrenttransfers=32", "lfs", "fetch",
                            "--include=Assets/**", "--exclude=", "origin", revision], check=True)
    def fetch(row):
        path = root / safe_relative(row["path"])
        if not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            if full:
                oid = row.get("lfs", {}).get("oid")
                temporary = path.with_suffix(path.suffix + ".partial")
                if oid:
                    payload = asset_git / ".git/lfs/objects" / oid[:2] / oid[2:4] / oid
                    # Copy-on-write if available; hard links would let an asset
                    # editing utility corrupt the immutable LFS object cache.
                    subprocess.run(["cp", "--reflink=auto", str(payload), str(temporary)], check=True)
                else:
                    temporary.write_bytes(subprocess.check_output(["git", "-C", str(asset_git), "cat-file", "blob", row["oid"]]))
            else:
                temporary = path.with_suffix(path.suffix + ".partial")
                with request(f"https://huggingface.co/datasets/{PIN['assets']['repository']}/resolve/{PIN['assets']['revision']}/{urllib.parse.quote(row['path'])}") as response, temporary.open("wb") as stream:
                    shutil.copyfileobj(response, stream)
        else:
            temporary = None
        payload = temporary or path
        sha256, blob = hashlib.sha256(), hashlib.sha1()
        blob.update(b"blob " + str(payload.stat().st_size).encode() + b"\0")
        with payload.open("rb") as stream:
            while chunk := stream.read(1024 * 1024):
                sha256.update(chunk)
                blob.update(chunk)
        sha = sha256.hexdigest()
        expected = row.get("lfs", {}).get("oid")
        if payload.stat().st_size != row["size"] or (expected and sha != expected) or (not expected and blob.hexdigest() != row["oid"]):
            raise RuntimeError(f"Asset digest mismatch: {row['path']}")
        if temporary:
            temporary.replace(path)
        return {"path": row["path"], "bytes": row["size"], "sha256": sha}
    from concurrent.futures import as_completed
    files = []
    last_update = time.monotonic()
    with ThreadPoolExecutor(max_workers=8 if full else 4) as pool:
        futures = [pool.submit(fetch, row) for row in rows]
        for future in as_completed(futures):
            files.append(future.result())
            if time.monotonic() - last_update >= 20:
                print(f"Verified {len(files)}/{len(rows)} assets", file=sys.stderr, flush=True)
                last_update = time.monotonic()
    files.sort(key=lambda row: row["path"])
    value = {**PIN["assets"], "task": PIN["smokeTask"], "layout": PIN["smokeLayout"],
             "scope": "full benchmark Assets" if full else "one official layout, not full benchmark assets", "files": files, "bytes": total,
             "downloadMirror": mirror, "authoritativeHashes": "pinned Hugging Face LFS SHA-256"}
    save(root / ".clawspine-assets.json", value)
    return {"assetFiles": len(files), "assetBytes": total, "root": str(root), "task": PIN["smokeTask"]}


def mirror_assets(rows, asset_git, working_root=None):
    """Use the official China mirror, enforcing the original HF content hashes."""
    from concurrent.futures import as_completed
    unique = {r["lfs"]["oid"]: r for r in rows if r.get("lfs")}
    def fetch(item):
        oid, row = item
        path = asset_git / ".git/lfs/objects" / oid[:2] / oid[2:4] / oid
        if path.is_file() and path.stat().st_size == row["size"]:
            return
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_suffix(".mirror-partial")
        if working_root is not None:
            local = working_root / safe_relative(row["path"])
            if local.is_file() and local.stat().st_size == row["size"] and file_sha256(local) == oid:
                shutil.copyfile(local, temporary)
                temporary.replace(path)
                return
        url = f"https://modelscope.cn/datasets/{PIN['assets']['repository']}/resolve/{PIN['assets']['modelscopeMirrorRevision']}/{urllib.parse.quote(row['path'])}"
        with request(url) as response, temporary.open("wb") as stream:
            shutil.copyfileobj(response, stream, length=1024 * 1024)
        if temporary.stat().st_size != row["size"] or file_sha256(temporary) != oid:
            raise RuntimeError(f"Mirror differs from pinned content: {row['path']}")
        temporary.replace(path)
    print(f"Official ModelScope mirror: {len(unique)} unique LFS objects", file=sys.stderr, flush=True)
    errors, completed, last_update = [], 0, time.monotonic()
    with ThreadPoolExecutor(max_workers=12) as pool:
        futures = {pool.submit(fetch, item): item[1]["path"] for item in unique.items()}
        for future in as_completed(futures):
            try:
                future.result()
                completed += 1
            except Exception as error:
                errors.append({"path": futures[future], "error": str(error)})
            if time.monotonic() - last_update >= 20:
                print(f"Mirror cache: {completed}/{len(unique)} objects, {len(errors)} errors", file=sys.stderr, flush=True)
                last_update = time.monotonic()
    save(asset_git.parent / "mirror-download.json", {"completed": completed, "expected": len(unique), "errors": errors})
    if errors:
        raise RuntimeError(f"{len(errors)} mirror assets failed. Verified bytes retained; retry or use --mirror huggingface")


def doctor(root):
    checks = []
    try:
        catalog = inventory(root)
        checks.append({"name": "source-and-task-inventory", "passed": True,
                       "canonicalTasks": catalog["canonicalTasks"], "configurations": catalog["runnableConfigurations"]})
    except Exception as error:
        checks.append({"name": "source-and-task-inventory", "passed": False, "error": str(error)})
    try:
        manifest = json.loads((root / ".clawspine-assets.json").read_text())
        if manifest["revision"] != PIN["assets"]["revision"]:
            raise ValueError("Asset revision mismatch")
        if not manifest.get("files") or PIN["smokeLayout"] not in {r["path"] for r in manifest["files"]}:
            raise ValueError("Empty/incomplete asset manifest")
        if manifest["scope"] == "full benchmark Assets" and (
            len(manifest["files"]) != PIN["assets"]["expectedFiles"]
            or sum(r["bytes"] for r in manifest["files"]) != PIN["assets"]["expectedBytes"]
        ):
            raise ValueError("Full asset manifest does not cover the pinned benchmark")
        for row in manifest["files"]:
            if file_sha256(root / safe_relative(row["path"])) != row["sha256"]:
                raise ValueError(f"Changed asset: {row['path']}")
        checks.append({"name": "assets", "passed": True, "scope": manifest["scope"], "files": len(manifest["files"])})
    except Exception as error:
        checks.append({"name": "smoke-assets", "passed": False, "error": str(error)})
    return {"checks": checks, "passed": all(c["passed"] for c in checks), "simulatorLaunched": False,
            "g1Supported": False, "nativeDshTested": False, "taskSuccess": None}


def status(cache):
    root = source_path(cache)
    plan = json.loads((root / ".clawspine-full-asset-plan.json").read_text())
    present = cached = present_bytes = cached_bytes = 0
    for row in plan["files"]:
        path = root / safe_relative(row["path"])
        if path.is_file() and path.stat().st_size == row["size"]:
            present += 1
            present_bytes += row["size"]
        oid = row.get("lfs", {}).get("oid")
        if oid:
            blob = Path(cache) / "assets-git/.git/lfs/objects" / oid[:2] / oid[2:4] / oid
            if blob.is_file() and blob.stat().st_size == row["size"]:
                cached += 1
                cached_bytes += row["size"]
    return {"revision": plan["revision"], "expectedFiles": len(plan["files"]), "expectedBytes": plan["bytes"],
            "materializedFiles": present, "materializedBytes": present_bytes,
            "lfsCachedFiles": cached, "lfsCachedBytes": cached_bytes,
            "check": "presence and byte size only; run doctor for SHA-256 verification"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, default=DEFAULT_CACHE)
    parser.add_argument("--output", type=Path, help="Write a new report (existing reports are preserved)")
    parser.add_argument("--mirror", choices=("huggingface", "modelscope"), default="huggingface")
    parser.add_argument("command", choices=("setup", "list", "status", "doctor", "download-smoke-assets", "download-assets", "runtime-sources"))
    args = parser.parse_args()
    if args.output and args.output.exists():
        parser.error("Output already exists; choose a new report")
    lock = None
    try:
        if args.command in ("download-assets", "download-smoke-assets"):
            args.cache.mkdir(parents=True, exist_ok=True)
            lock = (args.cache / ".download.lock").open("a")
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        root = source_path(args.cache)
        value = {"setup": lambda: setup(args.cache), "list": lambda: inventory(root),
                 "status": lambda: status(args.cache),
                 "doctor": lambda: doctor(root), "download-smoke-assets": lambda: fetch_assets(args.cache),
                 "download-assets": lambda: fetch_assets(args.cache, full=True, mirror=args.mirror),
                 "runtime-sources": lambda: runtime_sources(args.cache)}[args.command]()
        if args.output:
            save(args.output, value)
        print(json.dumps(value, indent=2, ensure_ascii=False))
        return 1 if value.get("passed") is False else 0
    except Exception as error:
        value = {"passed": False, "command": args.command, "error": str(error), "taskSuccess": None}
        if args.output:
            save(args.output, value)
        print(json.dumps(value, indent=2), file=sys.stderr)
        return 1
    finally:
        if lock:
            lock.close()


if __name__ == "__main__":
    raise SystemExit(main())
