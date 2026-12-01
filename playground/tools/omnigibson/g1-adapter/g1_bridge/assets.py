"""Pinned LOCAL WBC inputs; never silently download or accept substitute weights."""
from pathlib import Path
import hashlib

EXPECTED_SHA256 = {
    "stand.onnx": "f645da599d4ca3d29ed273c8f4712620bb680d34977469ca3aeabe5bb9631c18",
    "walk.onnx": "7c82255b6905ffcc4468fa7f8ddcf7b70db168cf1042107ccab887cb6a8e5407",
    "g1_29dof_with_hand.urdf": "3dcb9c361753f464fa1f0238cdf800af842909628fd153733075607881c12d62",
}

def retrieve_file_path(path, force_download=False):
    """Compatibility seam for original Homie constructor; force_download never enables networking."""
    value = Path(path)
    if "://" in str(path) or not value.is_absolute() or value.name not in EXPECTED_SHA256:
        raise ValueError("WBC requires an explicit known local file, not a remote URI")
    if value.is_symlink() or not value.is_file():
        raise ValueError("WBC asset is absent or not a regular nonsymlink file")
    actual = hashlib.sha256(value.read_bytes()).hexdigest()
    if actual != EXPECTED_SHA256[value.name]:
        raise ValueError("WBC local asset SHA-256 mismatch: " + value.name)
    return str(value)
