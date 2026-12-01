"""Controller-interface example: zero base velocity and no new joint targets.

Not a grasp, manipulation trajectory or reference task solution.
Check the live registry description for the complete supported API.
"""


def step(observation, elapsed_s, parameters):
    return {"upperJointPositions": {},
            "velocity": {"frame": "body", "vx": 0.0, "vy": 0.0, "wz": 0.0}}
