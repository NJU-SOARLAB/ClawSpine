"""Fall detection reflex for G1 humanoid."""


def data_handler(msg, ctx):
    imu = msg.get('imu_state', {})
    rpy = imu.get('rpy', [0, 0, 0])
    roll, pitch = abs(rpy[0]), abs(rpy[1])
    if roll > 0.8 or pitch > 0.8:
        ctx.emit('fall_detected', {'roll': rpy[0], 'pitch': rpy[1], 'severity': 'critical'})


def event_handler(event, ctx):
    ctx.notify_agent({'alert': 'FALL_DETECTED', 'data': event['data']})
