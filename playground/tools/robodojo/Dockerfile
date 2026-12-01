# Reuses the already installed Isaac 5.1 image; host Python and G1 images are untouched.
ARG BASE_IMAGE=clawspine/arena-vla-runtime:isaac5.1-aad4f25-rsl3.1.2
FROM ${BASE_IMAGE}
USER root
COPY runtime-requirements.txt /opt/robodojo-runtime-requirements.txt
RUN /isaac-sim/python.sh -m pip install --no-cache-dir --no-deps --target /opt/robodojo-deps -r /opt/robodojo-runtime-requirements.txt
COPY cuda_layout.py /opt/robodojo-cuda-layout.py
RUN /isaac-sim/python.sh /opt/robodojo-cuda-layout.py
ENV CUDA_HOME=/opt/robodojo-cuda
ENV LD_LIBRARY_PATH=/opt/robodojo-cuda/lib64:${LD_LIBRARY_PATH}
ENV PYTHONPATH=/opt/robodojo-deps:/robodojo:/robodojo/XPolicyLab:/robodojo/third_party/curobo:/robodojo/third_party/IsaacLab/source/isaaclab:/robodojo/third_party/IsaacLab/source/isaaclab_tasks:/robodojo/third_party/IsaacLab/source/isaaclab_assets
WORKDIR /output
ENTRYPOINT ["/isaac-sim/python.sh"]
