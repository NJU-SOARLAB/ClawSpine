#!/usr/bin/env python3
"""Download the public, unmodified pi05_base checkpoint with source provenance."""

import argparse
import base64
import concurrent.futures
import datetime
import hashlib
import json
import pathlib
import time
import urllib.parse
import urllib.request

import google_crc32c


BUCKET = "openpi-assets"
PREFIX = "checkpoints/pi05_base/"


def list_objects():
    result = []
    token = None
    while True:
        query = {"prefix": PREFIX}
        if token:
            query["pageToken"] = token
        url = f"https://storage.googleapis.com/storage/v1/b/{BUCKET}/o?{urllib.parse.urlencode(query)}"
        with urllib.request.urlopen(url, timeout=90) as response:
            page = json.load(response)
        result.extend(page.get("items", []))
        token = page.get("nextPageToken")
        if not token:
            return result


def fetch(item, destination):
    relative = item["name"][len(PREFIX):]
    target = destination / relative
    target.parent.mkdir(parents=True, exist_ok=True)
    size = int(item["size"])
    url = (
        f"https://storage.googleapis.com/{BUCKET}/{urllib.parse.quote(item['name'], safe='/')}"
        f"?generation={item['generation']}"
    )
    if not target.is_file() or target.stat().st_size != size:
        partial = target.with_name(target.name + ".partial")
        for attempt in range(5):
            offset = partial.stat().st_size if partial.exists() else 0
            if offset > size:
                raise RuntimeError(f"Oversized partial checkpoint: {partial}")
            if offset == size:
                break
            headers = {"Range": f"bytes={offset}-"} if offset else {}
            try:
                request = urllib.request.Request(url, headers=headers)
                with urllib.request.urlopen(request, timeout=120) as response:
                    if offset and response.status != 206:
                        raise RuntimeError("Server ignored a resume Range request")
                    with partial.open("ab" if offset else "wb") as stream:
                        while chunk := response.read(8 * 1024 * 1024):
                            stream.write(chunk)
                if partial.stat().st_size != size:
                    raise RuntimeError(f"Incomplete download: {relative}")
                break
            except Exception:
                if attempt == 4:
                    raise
                time.sleep(min(2 ** attempt, 10))
        # Empty checkpoint marker files have no data request to perform.
        partial.touch(exist_ok=True)
        partial.replace(target)
    sha256 = hashlib.sha256()
    md5 = hashlib.md5()
    crc32c = google_crc32c.Checksum()
    with target.open("rb") as stream:
        while chunk := stream.read(8 * 1024 * 1024):
            sha256.update(chunk)
            md5.update(chunk)
            crc32c.update(chunk)
    if item.get("md5Hash") and base64.b64encode(md5.digest()).decode() != item["md5Hash"]:
        raise RuntimeError(f"Remote MD5 mismatch: {target}")
    if base64.b64encode(crc32c.digest()).decode() != item["crc32c"]:
        raise RuntimeError(f"Remote CRC32C mismatch: {target}")
    receipt = {
        "path": relative,
        "size": size,
        "sha256": sha256.hexdigest(),
        "source_generation": item["generation"],
        "source_crc32c": item.get("crc32c"),
        "source_md5": item.get("md5Hash"),
        "source_checksum_verified": "crc32c",
    }
    print(json.dumps({"downloaded": relative, "bytes": size}), flush=True)
    return receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=pathlib.Path)
    args = parser.parse_args()
    args.destination.mkdir(parents=True, exist_ok=True)
    objects = list_objects()
    print(json.dumps({"objects": len(objects), "bytes": sum(int(i["size"]) for i in objects)}), flush=True)
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as executor:
        files = list(executor.map(lambda item: fetch(item, args.destination), objects))
    files.sort(key=lambda item: item["path"])
    # The digest covers paths, sizes, downloaded bytes and pinned GCS generations.
    digest = hashlib.sha256(json.dumps(files, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    manifest = {
        "checkpoint": "pi05_base",
        "source": f"gs://{BUCKET}/{PREFIX.rstrip('/')}",
        "retrieved_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "checkpoint_manifest_sha256": digest,
        "files": files,
        "bytes": sum(item["size"] for item in files),
        "fine_tuned": False,
    }
    (args.destination / "download-manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(json.dumps({"complete": True, "checkpoint_manifest_sha256": digest}), flush=True)


if __name__ == "__main__":
    main()
