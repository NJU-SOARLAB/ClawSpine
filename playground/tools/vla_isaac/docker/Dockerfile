# Pinned Arena/GR00T targets plus a thin, independently built runtime overlay.
# Named contexts must be the verified source checkouts, never the user's home.
ARG ISAAC_SIM_IMAGE=nvcr.io/nvidia/isaac-sim:5.1.0
ARG ARENA_RUNTIME_BASE=clawspine/arena-vla:isaac5.1-aad4f25
FROM ${ISAAC_SIM_IMAGE} AS python_vendor_snapshot
USER root
COPY protect_vendored_python.py /opt/clawspine/protect_vendored_python.py
RUN /isaac-sim/python.sh /opt/clawspine/protect_vendored_python.py export --snapshot /opt/clawspine/python-vendor-snapshot

FROM ${ISAAC_SIM_IMAGE} AS arena
USER root
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
ENV WORKDIR=/workspace ISAACLAB_PATH=/workspace/submodules/IsaacLab TERM=xterm
WORKDIR /workspace
LABEL org.clawspine.arena.revision="aad4f25f44cc439c363c2b60f1fd170dfd10d2a5" \
      org.clawspine.gr00t.revision="e29d8fc50b0e4745120ae3fb72447986fe638aa6" \
      org.clawspine.isaaclab.revision="5528d986d8909825a29f3c97656108abf054a261"

# Dependencies follow the pinned official Dockerfile. No host environment,
# driver, Docker socket, training data or weights is copied into either image.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates git git-lfs cmake sudo python3-pip ffmpeg \
    && rm -rf /var/lib/apt/lists/*
COPY --from=arena_source . /workspace/
COPY --from=gr00t_source . /workspace/submodules/Isaac-GR00T/
COPY --from=isaaclab_source . /workspace/submodules/IsaacLab/
RUN if [[ -e /usr/share/vulkan && -e /etc/vulkan ]]; then \
      mv /usr/share/vulkan /usr/share/vulkan_hidden; fi \
    && ln -s /isaac-sim submodules/IsaacLab/_isaac_sim \
    && chmod a+x /isaac-sim \
    && chmod -R a+rwX /isaac-sim/kit
RUN for package in submodules/IsaacLab/source/isaaclab*/; do \
      /isaac-sim/python.sh -m pip install --no-deps -e "$package"; done \
    && /isaac-sim/python.sh -m pip install flatdict==4.0.1 --no-build-isolation \
    && "${ISAACLAB_PATH}/isaaclab.sh" -i none
COPY --from=python_vendor_snapshot /opt/clawspine /opt/clawspine
# Isaac's pip vendor files are deduplication symlinks into other packages.
# Reinstall the same pip wheel before replacing packaging, otherwise its
# uninstall removes pip/_vendor/packaging/_structures.py's target.
RUN /isaac-sim/python.sh /opt/clawspine/protect_vendored_python.py restore --snapshot /opt/clawspine/python-vendor-snapshot \
    && /isaac-sim/python.sh -m pip install --force-reinstall --no-deps pip==24.3.1 \
    && if ! /isaac-sim/python.sh -c 'import qpsolvers; assert "osqp" in qpsolvers.available_solvers'; then \
      /isaac-sim/python.sh -m pip install qpsolvers==4.8.1; fi \
    && /isaac-sim/python.sh -m pip install 'packaging<24' pytest jupyter typing_extensions onnxruntime \
         'vuer[all]' lightwheel-sdk tenacity pyzmq msgpack \
    && /isaac-sim/python.sh -c 'import pip, pip._vendor.packaging._structures, packaging; from packaging.version import Version; assert Version(packaging.__version__) < Version("24")' \
    && /isaac-sim/python.sh -m pip --version \
    && /isaac-sim/python.sh -m pip install --no-deps -e /workspace \
    && /isaac-sim/python.sh -c 'import torch, numpy, pip._vendor.packaging._structures, torch._vendor.packaging._structures; assert torch.__version__ == "2.7.0+cu128"; assert torch.equal(torch.from_numpy(numpy.arange(4)), torch.arange(4)); print("Isaac CPU tensor + NumPy + vendored imports passed")' \
    && /isaac-sim/python.sh -m pip freeze > /workspace/image-python-freeze.txt
# The upstream root/password-changing interactive entrypoint is not needed.
# Runtime launchers must explicitly supply license choices and GPU capability.
ENTRYPOINT ["/isaac-sim/python.sh"]

# Shared layers, separate final images: simulation must run from arena, because
# GR00T downgrades transformers/gym/onnx/protobuf relative to this Isaac Lab pin.
# This avoids the upstream server image's old Torch 2.4 dependency mismatch.
FROM arena AS gr00t
ARG MAX_JOBS=4
ENV MAX_JOBS=${MAX_JOBS} CUDA_HOME=/usr/local/cuda-12.8
ENV PATH=/usr/local/cuda-12.8/bin:${PATH}
ENV LD_LIBRARY_PATH=/usr/local/cuda-12.8/lib64:${LD_LIBRARY_PATH}
RUN bash docker/setup/install_cuda.sh \
    && bash docker/setup/install_gr00t_deps.sh \
    && /isaac-sim/python.sh -m pip install msgpack==1.1.0 msgpack-numpy==0.4.8 termcolor==3.2.0 \
    && /isaac-sim/python.sh -m pip freeze > /workspace/image-python-freeze.txt
ENV PYTHONPATH=/workspace HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1
ENTRYPOINT ["/isaac-sim/python.sh"]

# Thin runtime overlay: no dependency on the gr00t stage, no model/CUDA rebuild.
# build_images.sh verifies the exact parent ID before and after this target.
FROM ${ARENA_RUNTIME_BASE} AS arena_runtime
USER root
ARG ARENA_RUNTIME_BASE_ID=sha256:a44993605b9b94021c2fcc1a474ee47d07eae530cf52153610b6264d546e0b6f
LABEL org.clawspine.runtime.base.image.id="${ARENA_RUNTIME_BASE_ID}" \
      org.clawspine.runtime.rsl-rl-lib="3.1.2"
COPY runtime-requirements.txt /opt/clawspine/runtime-requirements.txt
RUN /isaac-sim/python.sh -m pip install --dry-run --require-hashes \
      --report /workspace/runtime-pip-dry-run.json \
      -r /opt/clawspine/runtime-requirements.txt 'packaging<24' \
    && /isaac-sim/python.sh -c 'import json,re; from pathlib import Path; plan=json.loads(Path("/workspace/runtime-pip-dry-run.json").read_text())["install"]; normalized=lambda n: re.sub(r"[-_.]+", "-", n).lower(); allowed={normalized(line.split("==")[0]) for line in Path("/opt/clawspine/runtime-requirements.txt").read_text().splitlines() if line and not line.startswith("#")}; planned={normalized(item["metadata"]["name"]) for item in plan}; assert planned == allowed, (planned,allowed); assert not planned.intersection({"torch","torchvision","torchaudio","numpy","packaging","usd-core","isaacsim"}); print("Runtime dry-run verified: only nine SHA-locked additions, no Torch/NumPy/packaging/USD replacement")' \
    && /isaac-sim/python.sh -m pip install --no-deps --require-hashes \
      -r /opt/clawspine/runtime-requirements.txt \
    && /isaac-sim/python.sh -c 'import importlib.metadata as md,json; import torch,numpy,packaging,pip._vendor.packaging._structures,torch._vendor.packaging._structures; from packaging.requirements import Requirement; from rsl_rl.runners import OnPolicyRunner; from tensordict import TensorDict; assert md.version("rsl-rl-lib")=="3.1.2"; assert torch.__version__=="2.7.0+cu128"; assert numpy.__version__=="1.26.0"; assert packaging.__version__=="23.2"; required=[Requirement(raw) for raw in md.requires("rsl-rl-lib")]; assert all(md.version(req.name) in req.specifier for req in required if req.marker is None or req.marker.evaluate({"extra":""})); td=TensorDict({"x":torch.from_numpy(numpy.arange(4))},batch_size=[4]); assert torch.equal(td["x"],torch.arange(4)); result={"status":"passed","scope":"cpu-runtime-import-no-gpu-sim","rslRl":md.version("rsl-rl-lib"),"torch":torch.__version__,"numpy":numpy.__version__,"packaging":packaging.__version__,"tensordict":md.version("tensordict"),"rslDependenciesSatisfied":True,"vendorImports":True,"tensorDictCpu":True}; open("/workspace/runtime-acceptance.json","w").write(json.dumps(result,indent=2)+"\n"); print(json.dumps(result))' \
    && /isaac-sim/python.sh -m pip freeze > /workspace/runtime-python-freeze.txt
ENTRYPOINT ["/isaac-sim/python.sh"]
