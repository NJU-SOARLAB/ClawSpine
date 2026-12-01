#!/usr/bin/env python3
"""Public, pinned scene-resource acquisition; no simulator imports, installs or login.

Archives and extracted bytes are retained. A completed download is NOT a working
G1 environment. In particular BEHAVIOR data remain encrypted; this utility never
obtains a decryption key or accepts a license on the user's behalf.
"""
from __future__ import annotations

import argparse
import copy
from concurrent.futures import ThreadPoolExecutor
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile

GIB = 1024**3
ROOT_DEFAULT = Path.home() / ".cache/clawspine/scene-assets"
BEHAVIOR_COMMIT = "b1979916ec1549b10a4e65e630bc6504a9af1b00"
ARENA_COMMIT = "8b4a3a47fc53de23e8205089d71109a2e2348acd"
HF_REVISION = "9f0d57d465726976ed98138d3f8b8ca3e2186775"
HF_ROOT = f"https://huggingface.co/datasets/behavior-1k/zipped-datasets/resolve/{HF_REVISION}"
LIGHTWHEEL_ENDPOINT = "https://api-dev.lightwheel.net"
LICENSE_URL = "https://github.com/StanfordVL/BEHAVIOR-1K/blob/v3.9.2/OmniGibson/omnigibson/utils/asset_utils.py#L438-L449"


def utc():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def process_identity(pid):
    """Linux start ticks avoid reporting a reused PID as our active worker."""
    try:
        proc = Path(f"/proc/{pid}")
        fields = (proc / "stat").read_text().rsplit(")", 1)[1].split()
        if fields[0] == "Z":
            return None
        return {"pid": pid, "startTicks": fields[19], "commandSha256": hashlib.sha256((proc / "cmdline").read_bytes()).hexdigest()}
    except (FileNotFoundError, ProcessLookupError):
        return None


def write_json(path: Path, value):
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n")
    os.replace(tmp, path)


def sha256(path):
    h = hashlib.sha256()
    with Path(path).open("rb") as f:
        for chunk in iter(lambda: f.read(4 * 1024**2), b""):
            h.update(chunk)
    return h.hexdigest()


def stream_sha256(stream):
    h = hashlib.sha256()
    for chunk in iter(lambda: stream.read(4 * 1024**2), b""):
        h.update(chunk)
    return h.hexdigest()


def clean_url(url):
    parsed = urllib.parse.urlsplit(url)
    return urllib.parse.urlunsplit((parsed.scheme, parsed.hostname or "", parsed.path, "", ""))


def safe_member(name):
    p = PurePosixPath(name)
    if not name or p.is_absolute() or ".." in p.parts or "\\" in name or "\x00" in name or ":" in name:
        raise ValueError("unsafe archive member path")
    return p


def request(url, *, data=None, headers=None):
    headers = {"User-Agent": "ClawSpine-scene-assets/1", **(headers or {})}
    if data is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(data).encode()
    return urllib.request.urlopen(urllib.request.Request(url, data=data, headers=headers), timeout=45)


def json_request(url, data=None):
    with request(url, data=data) as res:
        return json.load(res)


class Budget:
    """Serialize allocations across downloads; preserve disk floor every chunk."""
    def __init__(self, root, limit, reserve):
        self.root, self.limit, self.reserve = root, limit, reserve
        self.used = sum(p.stat().st_size for p in root.rglob("*") if p.is_file() and not p.is_symlink())
        self.lock = threading.Lock()

    def acquire(self, count):
        with self.lock:
            if count < 0 or self.used + count > self.limit:
                raise RuntimeError("cache byte budget exceeded; increase --max-gib deliberately")
            if shutil.disk_usage(self.root).free - count < self.reserve:
                raise RuntimeError("free disk reserve would be violated")
            self.used += count


def download(url, path, budget, *, expected_size=None, expected_sha=None, progress=lambda **kw: None):
    """Resume only a server-confirmed matching range; never concatenate a 200."""
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_symlink():
        raise ValueError("refusing symlink download destination")
    if path.exists():
        digest = sha256(path)
        if expected_size is not None and path.stat().st_size != expected_size:
            raise RuntimeError("existing final artifact has wrong size; preserved without overwrite")
        if expected_sha and digest != expected_sha:
            raise RuntimeError("existing final artifact has wrong SHA256; preserved without overwrite")
        return {"path": str(path), "bytes": path.stat().st_size, "sha256": digest, "reused": True}
    partial = path.with_name(path.name + ".part")
    if partial.is_symlink():
        raise ValueError("refusing symlink partial destination")
    for attempt in range(4):
        offset = partial.stat().st_size if partial.exists() else 0
        if expected_size is not None and offset == expected_size:
            break
        try:
            headers = {"Range": f"bytes={offset}-"} if offset else {}
            with request(url, headers=headers) as res:
                if offset:
                    matched = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", res.headers.get("Content-Range", ""))
                    if res.status != 206 or not matched or int(matched[1]) != offset:
                        raise RuntimeError("server did not honor resume range; partial preserved")
                    if expected_size is not None and int(matched[3]) != expected_size:
                        raise RuntimeError("server changed artifact size during resume")
                elif res.status != 200:
                    raise RuntimeError(f"unexpected HTTP status {res.status}")
                announced = res.headers.get("Content-Length")
                total = offset + int(announced) if announced else expected_size
                if expected_size is not None and total is not None and total != expected_size:
                    raise RuntimeError("server Content-Length differs from pinned manifest")
                written, last_report = offset, 0.0
                with partial.open("ab") as out:
                    while chunk := res.read(1024**2):
                        if expected_size is not None and written + len(chunk) > expected_size:
                            raise RuntimeError("response body exceeds pinned artifact size")
                        budget.acquire(len(chunk))
                        out.write(chunk)
                        written += len(chunk)
                        if time.monotonic() - last_report > 3:
                            progress(downloadedBytes=written, totalBytes=total)
                            last_report = time.monotonic()
                    out.flush()
                    os.fsync(out.fileno())
                if total is not None and written != total:
                    raise OSError("incomplete body")
                if expected_size is None:
                    expected_size = total
                break
        except (OSError, urllib.error.URLError) as exc:
            if attempt == 3:
                # Signed URLs / credentials must never appear in exception logs.
                raise RuntimeError(f"download transport failure ({type(exc).__name__}); partial retained") from None
            time.sleep(min(2**attempt, 4))
    digest = sha256(partial)
    if expected_size is not None and partial.stat().st_size != expected_size:
        raise RuntimeError("download size verification failed; partial retained")
    if expected_sha and digest != expected_sha:
        raise RuntimeError("download SHA256 verification failed; partial retained")
    os.replace(partial, path)
    return {"path": str(path), "bytes": path.stat().st_size, "sha256": digest, "source": clean_url(url)}


def extract_zip(archive, destination, budget):
    """Bound extraction, reject links/traversal, resume files only after CRC match."""
    destination.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(archive) as z:
        infos = z.infolist()
        seen = set()
        for info in infos:
            name = str(safe_member(info.filename))
            if name in seen:
                raise ValueError("duplicate archive member")
            seen.add(name)
            if stat.S_ISLNK(info.external_attr >> 16):
                raise ValueError("archive symlink refused")
        inventory = []
        for info in infos:
            target = destination / str(safe_member(info.filename))
            if any(p.is_symlink() for p in [target, *target.parents]):
                raise ValueError("symlink extraction path refused")
            if info.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            if target.exists():
                # Existing bytes must match the source archive, never trust size.
                with z.open(info) as inp:
                    expected = stream_sha256(inp)
                if target.stat().st_size != info.file_size or sha256(target) != expected:
                    raise RuntimeError("existing extraction differs; preserved without overwrite")
            else:
                tmp = target.with_name(target.name + ".extracting")
                if tmp.is_symlink():
                    raise ValueError("symlink extraction partial refused")
                with z.open(info) as inp, tmp.open("wb") as out:
                    while chunk := inp.read(1024**2):
                        budget.acquire(len(chunk))
                        out.write(chunk)
                os.replace(tmp, target)
            inventory.append({"path": str(target.relative_to(destination)), "bytes": info.file_size, "sha256": sha256(target)})
    return inventory


def recipes(include_behavior):
    result = [
        {"id": "behavior-source", "url": f"https://codeload.github.com/StanfordVL/BEHAVIOR-1K/zip/{BEHAVIOR_COMMIT}", "revision": BEHAVIOR_COMMIT, "size": 486640980, "sha256": "f71c39965eaa2fc5088699554a2980ab1168b69dee5f1d4315eae7718abd1d8f", "destination": "sources/BEHAVIOR-1K-v3.9.2"},
        {"id": "arena-source", "url": f"https://codeload.github.com/isaac-sim/IsaacLab-Arena/zip/{ARENA_COMMIT}", "revision": ARENA_COMMIT, "size": 3066930, "sha256": "41bdf2302cea084694a1f11a283d610cda6e4fa1c2e5ab3d8edfc1ebcaae82cd", "destination": "sources/IsaacLab-Arena-release-0.2.1"},
        {"id": "omnigibson-robot-assets", "url": f"{HF_ROOT}/omnigibson-robot-assets-3.8.2.zip", "revision": HF_REVISION, "size": 641004353, "sha256": "3d813b2181e0581cf2300a40892de70f8475fe59346ceeea4fb9bf7ff21ce126", "destination": "behavior/data/omnigibson-robot-assets"},
        {"id": "behavior-task-instances", "url": f"{HF_ROOT}/2026-challenge-task-instances.zip", "revision": HF_REVISION, "size": 108543852, "sha256": "d4ac3d72dd585178e85d542f28d1b48233b886c80e196e2f9d3aa5993ba21f81", "destination": "behavior/data/2026-challenge-task-instances"},
        {"id": "lightwheel-kitchen-layout1-style1", "lightwheel": True, "destination": "lightwheel/robocasa-kitchen-layout1-style1"},
    ]
    if include_behavior:
        result.append({"id": "behavior-scene-assets", "url": f"{HF_ROOT}/behavior-1k-assets-3.9.0.zip", "revision": HF_REVISION, "size": 31457673073, "sha256": "09e9fce600f841dc611aa96c0b1b9f9074f56f0e67898b37b39bd00c38a0095e", "destination": "behavior/data/behavior-1k-assets", "encrypted": True})
    return result


def run(args):
    root = Path(args.cache).expanduser().resolve()
    root.mkdir(parents=True, exist_ok=True)
    with (root / "download.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        previous = json.loads((root / "status.json").read_text()) if (root / "status.json").exists() else {}
        state = {"schema": "clawspine.scene-assets.v1", "pid": os.getpid(), "processIdentity": process_identity(os.getpid()), "startedAt": utc(), "status": "running", "reserveBytes": args.reserve_gib * GIB, "maxCacheBytes": args.max_gib * GIB, "runtimeInstalled": False, "gpuLaunched": False, "components": copy.deepcopy(previous.get("components", {}))}
        if not args.behavior_license_approved:
            state["components"]["behavior-scene-assets"] = {"status": "blocked-user-license-approval", "licenseUrl": LICENSE_URL, "compressedBytes": 31457673073, "reason": "User must explicitly approve non-commercial academic research / OmniGibson-only terms. No key or encrypted scene archive downloaded."}
        else:
            state["behaviorLicenseApproval"] = {"assertedByCaller": True, "note": args.behavior_approval_note, "recordedAt": utc(), "termsUrl": LICENSE_URL}
            state["behaviorDecryptionKeyInstalled"] = False
        state_lock = threading.Lock()
        budget = Budget(root, args.max_gib * GIB, args.reserve_gib * GIB)

        def update(component, **changes):
            with state_lock:
                state["components"].setdefault(component, {}).update(changes)
                state["updatedAt"] = utc()
                write_json(root / "status.json", state)

        def component(recipe):
            ident = recipe["id"]
            update(ident, status="resolving", destination=str(root / recipe["destination"]))
            try:
                if recipe.get("lightwheel"):
                    pin_path = root / f"{ident}.pin.json"
                    if pin_path.exists():
                        pin = json.loads(pin_path.read_text())
                        answer = json_request(f"{LIGHTWHEEL_ENDPOINT}/floorplan/v1/usd/id-get", {"uuid": pin["revision"]})
                        if answer.get("versionUuid") != pin["revision"]:
                            raise RuntimeError("Lightwheel returned another version for pinned ID")
                    else:
                        answer = json_request(f"{LIGHTWHEEL_ENDPOINT}/floorplan/v1/usd/get", {"scene": "robocasakitchen", "backend": "robocasa", "layout_id": 1, "style_id": 1})
                        pin = {"revision": answer["versionUuid"], "metadata": answer["metadata"], "endpoint": LIGHTWHEEL_ENDPOINT, "source": clean_url(answer["fileUrl"])}
                        write_json(pin_path, pin)
                    recipe["url"] = answer["fileUrl"]
                    recipe["revision"] = pin["revision"]
                    if pin.get("archiveSha256"):
                        recipe["sha256"], recipe["size"] = pin["archiveSha256"], pin["archiveBytes"]
                    update(ident, metadata=pin["metadata"], licenseStatus="retain bundled licenses; no redistribution authorization inferred")
                update(ident, status="downloading", revision=recipe["revision"])
                archive = root / "archives" / f"{ident}.zip"
                prior = previous.get("components", {}).get(ident, {})
                if prior.get("revision") == recipe["revision"] and prior.get("archive"):
                    recipe.setdefault("size", prior["archive"]["bytes"])
                    recipe.setdefault("sha256", prior["archive"]["sha256"])
                artifact = download(recipe["url"], archive, budget, expected_size=recipe.get("size"), expected_sha=recipe.get("sha256"), progress=lambda **kw: update(ident, **kw))
                if recipe.get("lightwheel"):
                    pin.update(archiveSha256=artifact["sha256"], archiveBytes=artifact["bytes"])
                    write_json(pin_path, pin)
                update(ident, status="extracting", archive=artifact)
                destination = root / recipe["destination"]
                inventory = extract_zip(archive, destination, budget)
                inventory_path = root / f"{ident}.inventory.json"
                write_json(inventory_path, {"archiveSha256": artifact["sha256"], "destination": str(destination), "files": inventory})
                usd = [x["path"] for x in inventory if x["path"].endswith((".usd", ".usda", ".usdc"))]
                licenses = [x["path"] for x in inventory if re.search(r"license|copyright|notice", x["path"], re.I)]
                update(ident, status="downloaded-encrypted-not-runtime-ready" if recipe.get("encrypted") else "downloaded-not-runtime-tested", extractedBytes=sum(x["bytes"] for x in inventory), fileCount=len(inventory), usdFileCount=len(usd), sceneEntrypoints=[p for p in usd if p.endswith("/scene.usd") or p == "scene.usd"], licenseFiles=licenses, inventory={"path": str(inventory_path), "sha256": sha256(inventory_path)})
                print(f"{utc()} {ident}: downloaded and hash-inventoried ({len(inventory)} files)", flush=True)
            except Exception as exc:
                message = str(exc) if isinstance(exc, (RuntimeError, ValueError)) else type(exc).__name__
                update(ident, status="failed-resumable", error=message)
                print(f"{utc()} {ident}: {message}", flush=True)

        for recipe in recipes(args.behavior_license_approved):
            update(recipe["id"], status="pending")
        with ThreadPoolExecutor(max_workers=2) as executor:
            list(executor.map(component, recipes(args.behavior_license_approved)))
        state["status"] = "finished-with-blockers" if any(x["status"].startswith(("failed", "blocked")) for x in state["components"].values()) else "downloads-complete-not-runtime-tested"
        state["finishedAt"] = utc()
        write_json(root / "status.json", state)
        return 1 if any(x["status"].startswith("failed") for x in state["components"].values()) else 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["download", "status", "verify"])
    parser.add_argument("--cache", default=str(ROOT_DEFAULT))
    parser.add_argument("--reserve-gib", type=int, default=40)
    parser.add_argument("--max-gib", type=int, default=120)
    parser.add_argument("--background", action="store_true")
    parser.add_argument("--behavior-license-approved", action="store_true", help="Only after the human explicitly approved the linked data license; does not fetch a decryption key")
    parser.add_argument("--behavior-approval-note", default="", help="Record the explicit human confirmation and scope, not a credential")
    args = parser.parse_args()
    root = Path(args.cache).expanduser().resolve()
    if root in [Path("/"), Path.home(), Path.cwd()] or args.reserve_gib < 40 or args.max_gib < 1:
        parser.error("use a dedicated cache, reserve >=40GiB and a positive bounded cache limit")
    if args.behavior_license_approved and not args.behavior_approval_note.strip():
        parser.error("record the explicit human confirmation with --behavior-approval-note")
    if args.command == "status":
        state = json.loads((root / "status.json").read_text())
        if state.get("status") == "running":
            identity = process_identity(state["pid"])
            if identity is None or (state.get("processIdentity") is not None and identity != state["processIdentity"]):
                state["status"] = "interrupted-resumable"
        print(json.dumps(state, ensure_ascii=False, indent=2))
        return 0
    if args.command == "verify":
        checked = 0
        state = json.loads((root / "status.json").read_text())
        for c in state["components"].values():
            if not c.get("inventory"):
                continue
            inv_path = Path(c["inventory"]["path"])
            if sha256(inv_path) != c["inventory"]["sha256"] or sha256(c["archive"]["path"]) != c["archive"]["sha256"]:
                raise RuntimeError("manifest or archive hash mismatch")
            inventory = json.loads(inv_path.read_text())
            for entry in inventory["files"]:
                p = Path(inventory["destination"]) / str(safe_member(entry["path"]))
                if p.stat().st_size != entry["bytes"] or sha256(p) != entry["sha256"]:
                    raise RuntimeError("extracted asset hash mismatch")
                checked += 1
        if not checked:
            raise RuntimeError("no completed asset files available for verification")
        print(json.dumps({"verifiedFiles": checked, "allDownloadedFilesIntact": True, "incompleteComponents": [key for key, value in state["components"].items() if not value["status"].startswith("downloaded-")], "runtimeTested": False}))
        return 0
    if args.background:
        root.mkdir(parents=True, exist_ok=True)
        log_path = root / "download.log"
        command = [sys.executable, str(Path(__file__).resolve()), *[x for x in sys.argv[1:] if x != "--background"]]
        with log_path.open("ab") as log:
            child = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
        print(json.dumps({"pid": child.pid, "log": str(log_path), "status": str(root / "status.json"), "resumeCommand": command}))
        return 0
    return run(args)


if __name__ == "__main__":
    sys.exit(main())
