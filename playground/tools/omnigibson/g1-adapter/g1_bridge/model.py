"""The exact static index subset used by Homie; no simulated state or kinematics oracle."""
from pathlib import Path
import json

SPEC = json.loads((Path(__file__).with_name("robot-spec.json")).read_text())
WBC_JOINT_NAMES = tuple(SPEC["wbcJointNames"])
NATIVE_JOINT_NAMES = tuple(SPEC["nativeJointNames"])

class IndexRobotModel:
    # Native G1HomiePolicyV2/G1DecoupledWholeBodyPolicy only use these indices and num_dofs.
    # Values were extracted from original G1SupplementalInfo and WBC joint-order YAML.
    num_dofs = 43

    def get_joint_group_indices(self, name):
        return list(SPEC["groups"][name])
