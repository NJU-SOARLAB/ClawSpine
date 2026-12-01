"""Battery monitoring reflex for G1 humanoid."""


def data_handler(msg, ctx):
    soc = msg.get('soc', 100)
    if soc < 15:
        ctx.emit('battery_critical', {'soc': soc})
    elif soc < 30:
        ctx.emit('battery_low', {'soc': soc})


def event_handler(event, ctx):
    ctx.notify_agent({'alert': 'BATTERY_CRITICAL', 'soc': event['data']['soc']})
