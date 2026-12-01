#!/usr/bin/env python3
"""Loopback HTTP transport for the official, unmodified OpenPI pi05_base model.

POST /infer accepts {"images": {"base_0_rgb": "<base64 PNG>", ...},
"state": [<1..32 finite numbers>], "prompt": "..."}. Omitted camera slots are
masked out. State normalization and action interpretation belong to the caller.
The response contains the complete raw 50 x 32 model action chunk.
"""

import argparse
import base64
import dataclasses
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.metadata
import io
import json
import logging
import math
import os
import pathlib
import subprocess
import sys
import threading
import time


IMAGE_KEYS = ("base_0_rgb", "left_wrist_0_rgb", "right_wrist_0_rgb")
MAX_BODY_BYTES = 24 * 1024 * 1024
SOURCE_COMMIT = "215abfb217dbac7d5f1273282331b9b1866c0479"


class InferenceError(RuntimeError):
    """A model/runtime failure, separate from invalid HTTP input."""


def sha256_file(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while chunk := stream.read(8 * 1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def provenance(cache_root):
    """Verify the actual cached bytes before advertising or loading a model."""
    source = cache_root / "openpi"
    checkpoint = cache_root / "checkpoints/pi05_base"
    manifest = json.loads((checkpoint / "download-manifest.json").read_text())
    files = manifest["files"]
    digest = hashlib.sha256(json.dumps(files, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    if digest != manifest["checkpoint_manifest_sha256"]:
        raise ValueError("Checkpoint manifest digest mismatch")
    for item in files:
        path = checkpoint / item["path"]
        if path.stat().st_size != item["size"] or sha256_file(path) != item["sha256"]:
            raise ValueError(f"Checkpoint file digest mismatch: {item['path']}")
    commit = subprocess.check_output(["git", "-C", str(source), "rev-parse", "HEAD"], text=True).strip()
    if commit != SOURCE_COMMIT:
        raise ValueError(f"OpenPI source commit differs from configured commit: {commit}")
    dirty = subprocess.check_output(
        ["git", "-C", str(source), "status", "--porcelain", "--untracked-files=no"], text=True
    ).strip()
    if dirty:
        raise ValueError("OpenPI tracked source files are modified")
    return {
        "model": "pi05_base",
        "checkpoint_source": manifest["source"],
        "checkpoint_directory": str(checkpoint),
        "checkpoint_manifest_sha256": digest,
        "checkpoint_bytes": manifest["bytes"],
        "checkpoint_files_verified": len(files),
        "source_checksum_verification": sorted({item.get("source_checksum_verified", "not_recorded") for item in files}),
        "openpi_source": "https://github.com/Physical-Intelligence/openpi",
        "openpi_commit": commit,
        "openpi_source_directory": str(source),
        "openpi_uv_lock_sha256": sha256_file(source / "uv.lock"),
        "runtime_sha256": sha256_file(pathlib.Path(__file__).resolve()),
        "python": sys.version,
        "packages": {
            name: importlib.metadata.version(name)
            for name in ("openpi", "jax", "jaxlib", "flax", "orbax-checkpoint", "numpy", "sentencepiece")
        },
        "tokenizer": {
            "source": "gs://big_vision/paligemma_tokenizer.model",
            "path": str(cache_root / "openpi-data/big_vision/paligemma_tokenizer.model"),
            "sha256": sha256_file(cache_root / "openpi-data/big_vision/paligemma_tokenizer.model"),
        },
        "fine_tuned": False,
        "normalization": "none; caller supplies model-space state; raw model-space actions are returned",
        "available_norm_stats": sorted(path.parent.name for path in (checkpoint / "assets").glob("*/norm_stats.json")),
        "norm_stats_files": {
            path.parent.name: {"path": str(path), "sha256": sha256_file(path)}
            for path in sorted((checkpoint / "assets").glob("*/norm_stats.json"))
        },
        "robot_mapping": None,
        "gpu_allocator": os.environ.get("XLA_PYTHON_CLIENT_ALLOCATOR", "default"),
    }


def decode_observation(payload):
    import numpy as np
    from PIL import Image

    if not isinstance(payload, dict):
        raise ValueError("Request must be a JSON object")
    prompt = payload.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip():
        raise ValueError("prompt must be a nonempty string")
    state = payload.get("state")
    if not isinstance(state, list) or not 1 <= len(state) <= 32:
        raise ValueError("state must be a list containing 1 to 32 model-space numbers")
    if any(isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) for value in state):
        raise ValueError("state values must be finite numbers")
    images = payload.get("images")
    if not isinstance(images, dict) or not images or set(images) - set(IMAGE_KEYS):
        raise ValueError(f"images must contain one or more of {IMAGE_KEYS}")
    image_masks = payload.get("image_masks", {})
    if not isinstance(image_masks, dict) or set(image_masks) - set(IMAGE_KEYS):
        raise ValueError("image_masks keys must be official image slot names")
    if any(not isinstance(value, bool) for value in image_masks.values()):
        raise ValueError("image_masks values must be boolean")
    decoded = {}
    masks = {}
    for key in IMAGE_KEYS:
        value = images.get(key)
        if value is None:
            if image_masks.get(key, False):
                raise ValueError(f"image_masks cannot mark absent image {key} as valid")
            decoded[key] = np.zeros((224, 224, 3), dtype=np.uint8)
            masks[key] = np.bool_(False)
            continue
        if not isinstance(value, str):
            raise ValueError(f"{key} must be a base64 PNG string")
        if value.startswith("data:image/png;base64,"):
            value = value.removeprefix("data:image/png;base64,")
        try:
            with Image.open(io.BytesIO(base64.b64decode(value, validate=True))) as image:
                if image.format != "PNG":
                    raise ValueError("Only PNG images are supported")
                if image.width * image.height > 16_000_000:
                    raise ValueError("Image exceeds 16 megapixels")
                decoded[key] = np.asarray(image.convert("RGB"))
        except Exception as error:
            raise ValueError(f"Invalid PNG in {key}: {error}") from error
        masks[key] = np.bool_(image_masks.get(key, True))
    if not any(masks.values()):
        raise ValueError("At least one image must be present and valid")
    state_array = np.asarray(state, dtype=np.float32)
    if not np.isfinite(state_array).all():
        raise ValueError("state values must fit finite float32")
    return {"image": decoded, "image_mask": masks, "state": state_array, "prompt": prompt}


class Runtime:
    def __init__(self, cache_root, *, seed, steps):
        self.cache_root = cache_root
        self.seed = seed
        self.steps = steps
        self.provenance = provenance(cache_root)
        self.policy = None
        self.lock = threading.Lock()
        self.status = "available"
        self.last_error = None
        self.calls = 0
        self.config = {
            "class": "openpi.models.pi0_config.Pi0Config",
            "pi05": True,
            "action_dim": 32,
            "action_horizon": 50,
            "max_token_len": 200,
            "dtype": "bfloat16",
            "paligemma_variant": "gemma_2b",
            "action_expert_variant": "gemma_300m",
            "discrete_state_input": True,
        }

    def health(self):
        return {
            "ok": self.status != "failed",
            "status": self.status,
            "model_loaded": self.policy is not None,
            "load_mode": "lazy_on_first_infer",
            "calls": self.calls,
            "last_error": self.last_error,
            "provenance": self.provenance,
            "model_config": self.config,
            "sampling": {"seed": self.seed, "num_steps": self.steps, "rng": "advances after each inference"},
            "input": {
                "images": {key: "base64 PNG; absent slots are masked" for key in IMAGE_KEYS},
                "state": "1..32 floats already in model space; official tokenizer discretizes, then pads to 32",
                "prompt": "passed to official PaligemmaTokenizer unchanged by this transport",
                "image_preprocessing": "official ResizeImages(224,224) and uint8 to [-1,1] conversion",
            },
            "output": {"actions": [50, 32], "space": "raw model output; no unnormalization or robot interpretation"},
        }

    def load(self):
        import jax
        import jax.numpy as jnp
        from openpi import transforms
        from openpi.models import model, pi0_config, tokenizer
        from openpi.policies.policy import Policy

        self.status = "loading"
        config = pi0_config.Pi0Config(pi05=True)
        self.config = {"class": self.config["class"], **dataclasses.asdict(config)}
        self.provenance["devices"] = [str(device) for device in jax.devices()]
        parameters = model.restore_params(self.cache_root / "checkpoints/pi05_base/params", dtype=jnp.bfloat16)
        loaded_model = config.load(parameters)
        self.policy = Policy(
            loaded_model,
            transforms=[
                transforms.ResizeImages(224, 224),
                transforms.TokenizePrompt(tokenizer.PaligemmaTokenizer(config.max_token_len), discrete_state_input=True),
                transforms.PadStatesAndActions(config.action_dim),
            ],
            output_transforms=[],
            sample_kwargs={"num_steps": self.steps},
        )
        # The pinned Policy constructor uses `rng or ...`, which cannot truth-test
        # a JAX typed key. Set the requested seed after its default initialization.
        self.policy._rng = jax.random.key(self.seed)
        self.status = "ready"

    def infer(self, payload):
        import numpy as np

        observation = decode_observation(payload)
        with self.lock:
            try:
                if self.policy is None:
                    self.load()
                self.status = "inferencing"
                started = time.monotonic()
                result = self.policy.infer(observation)
                actions = result["actions"]
                if actions.shape != (50, 32):
                    raise RuntimeError(f"Unexpected model action shape: {actions.shape}")
                if not np.isfinite(actions).all():
                    raise RuntimeError("Model returned non-finite actions")
                self.calls += 1
                self.status = "ready"
                self.last_error = None
                return {
                    "actions": actions.tolist(),
                    "action_shape": list(actions.shape),
                    "action_space": "raw_model_output",
                    "unnormalized": False,
                    "call_index": self.calls,
                    "inference_seconds": time.monotonic() - started,
                    "checkpoint_manifest_sha256": self.provenance["checkpoint_manifest_sha256"],
                    "metadata": {"provenance": self.provenance, "model_config": self.config},
                }
            except Exception as error:
                self.status = "failed"
                self.last_error = f"{type(error).__name__}: {error}"
                raise InferenceError(self.last_error) from error


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache-root", type=pathlib.Path, default=pathlib.Path(os.environ.get(
        "CLAWSPINE_BASIC_SKILLS_CACHE", pathlib.Path(os.environ.get("XDG_CACHE_HOME", "~/.cache")).expanduser() / "clawspine/basic-skills"
    )))
    parser.add_argument("--host", choices=["127.0.0.1"], default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8115)
    parser.add_argument("--seed", type=int, default=0)
    parser.add_argument("--steps", type=int, default=10)
    parser.add_argument("--validate-only", action="store_true", help="Verify checkpoint bytes and imports on CPU, then exit")
    args = parser.parse_args()
    if args.steps < 1:
        parser.error("--steps must be positive")
    args.cache_root = args.cache_root.expanduser().resolve()
    os.environ["OPENPI_DATA_HOME"] = str(args.cache_root / "openpi-data")
    os.environ.setdefault("XLA_PYTHON_CLIENT_PREALLOCATE", "false")
    # Co-hosted simulation needs the model-loader's temporary GPU buffers back.
    # JAX's default pool retains its high-water allocation even without preallocation.
    os.environ.setdefault("XLA_PYTHON_CLIENT_ALLOCATOR", "platform")
    if args.validate_only:
        os.environ["JAX_PLATFORMS"] = "cpu"
        os.environ["CUDA_VISIBLE_DEVICES"] = ""
    # Pin imports to the official cached checkout, including the source client.
    sys.path.insert(0, str(args.cache_root / "openpi/src"))
    sys.path.insert(0, str(args.cache_root / "openpi/packages/openpi-client/src"))
    runtime = Runtime(args.cache_root, seed=args.seed, steps=args.steps)
    if args.validate_only:
        import jax
        import flax.nnx as nnx
        from flax.traverse_util import flatten_dict
        import orbax.checkpoint as ocp
        from openpi.models import pi0_config, tokenizer
        from openpi.policies.policy import Policy  # noqa: F401
        config = pi0_config.Pi0Config(pi05=True)
        import numpy as np
        tokens, mask = tokenizer.PaligemmaTokenizer(config.max_token_len).tokenize("validation", np.zeros(32))
        shape_model = nnx.eval_shape(config.create, jax.random.key(0))
        _, state = nnx.split(shape_model)
        expected = flatten_dict(state.to_pure_dict())
        with ocp.PyTreeCheckpointer() as reader:
            observed = flatten_dict(reader.metadata(args.cache_root / "checkpoints/pi05_base/params")["params"])
        if all(key[-1] == "value" for key in observed):
            observed = {key[:-1]: value for key, value in observed.items()}
        for key, value in expected.items():
            if key not in observed or value.shape != observed[key].shape:
                raise ValueError(f"Checkpoint parameter differs from original pi05 config: {key}")
        print(json.dumps({
            "verified": True,
            "parameter_shapes_verified": len(expected),
            "token_shape": list(tokens.shape),
            "mask_shape": list(mask.shape),
            **runtime.health(),
        }, indent=2))
        return

    class Handler(BaseHTTPRequestHandler):
        def send_json(self, status, payload):
            body = json.dumps(payload, allow_nan=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path == "/health":
                self.send_json(200, runtime.health())
            else:
                self.send_json(404, {"error": "not_found"})

        def do_POST(self):
            if self.path != "/infer":
                self.send_json(404, {"error": "not_found"})
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= MAX_BODY_BYTES:
                    self.send_json(413, {"error": "Expected a JSON request body of at most 24 MiB"})
                    return
                payload = json.loads(self.rfile.read(length))
                result = runtime.infer(payload)
            except (ValueError, TypeError, OverflowError) as error:
                self.send_json(400, {"error": str(error)})
                return
            except Exception as error:
                logging.exception("pi05 inference failed")
                self.send_json(500, {"error": f"{type(error).__name__}: {error}"})
                return
            self.send_json(200, result)

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(json.dumps({"listening": f"http://{args.host}:{args.port}", **runtime.health()}), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
