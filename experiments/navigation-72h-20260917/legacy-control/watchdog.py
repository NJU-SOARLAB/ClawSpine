#!/usr/bin/env python3
"""Independent deterministic budget guard, including while Codex is working."""
import fcntl
from supervisor import ROOT, tick

lock=(ROOT/'control/watchdog.lock').open('a')
try:
    fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
except BlockingIOError:
    raise SystemExit(0)
tick(allow_review=False)
