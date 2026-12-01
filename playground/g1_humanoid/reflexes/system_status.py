"""System status timer reflex — emits system_status event every tick.

Subscribes to timer:3000 (every 3s). Collects battery, joints, IMU, pose from blackboard
and emits a consolidated system_status event for the Maintenance Agent.

Numbers are rounded to save tokens in LLM context.
"""


def handle(msg, ctx):
    """Collect system state from blackboard and emit system_status event."""
    def _rl(values, decimals=3):
        if not isinstance(values, (list, tuple)):
            return values
        return [round(v, decimals) if isinstance(v, float) else v for v in values]

    bb = ctx.get_blackboard()
    system = bb.get('_system', {})

    status = {
        'battery_percent': system.get('battery_percent', -1),
        'sensors_online': system.get('sensors_online', []),
        'moving': system.get('moving', False),
        'position': _rl(system.get('position', [0.0, 0.0, 0.0])),
        'orientation': _rl(system.get('orientation', [0.0, 0.0, 0.0, 1.0]), 3),
        'degraded': system.get('degraded', False),
        'tick_time': round(msg.get('_tick_time', 0), 1),
    }

    ctx.emit('system_status', status)
