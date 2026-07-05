#!/usr/bin/env python3
"""Launch wfica against a fresh .ica on the ALREADY-HELD tunnel and hold the
Xvfb :99 + wfica session alive for the supervised atlas census.

Uses SubprocessAccessOps.launch_wfica (the proven sudo-Popen path). Does NOT
touch the VPN — the atlas_hold.py holder owns the tunnel; on stop this only
tears down Xvfb/wfica. Writes atlas_RENDER_STARTED, then holds until
atlas_RENDER_STOP (or timeout).
"""
import os
import pathlib
import subprocess
import sys
import time

HERE = pathlib.Path(__file__).resolve().parent
WORKER = HERE.parent
SRC = str(WORKER / "src")
WORK = os.environ.get("WININ_WORK", "/tmp/winin-ops")
ICA = sys.argv[1] if len(sys.argv) > 1 else os.path.join(WORK, "winin_atlas.ica")
STARTED = os.path.join(WORK, "atlas_RENDER_STARTED")
STOP = os.path.join(WORK, "atlas_RENDER_STOP")
HOLD = int(os.environ.get("WININ_RENDER_HOLD", "2400"))

for m in (STARTED, STOP):
    try:
        os.remove(m)
    except FileNotFoundError:
        pass

sys.path.insert(0, SRC)
from winin_worker.access_subgraph import build_subprocess_ops  # noqa: E402

ops = build_subprocess_ops(str(WORKER), work_dir=WORK)
try:
    ops.launch_wfica(ICA)            # sudo Popen: fresh root Xvfb :99 + wfica
    pathlib.Path(STARTED).write_text("wfica launched vs " + ICA)
    print("RENDER wfica launched vs", ICA)
    w = 0
    while w < HOLD:
        if os.path.exists(STOP):
            print("RENDER STOP requested at %ds" % w)
            break
        time.sleep(2)
        w += 2
finally:
    # Tear down ONLY the render session — leave the VPN tunnel to the holder.
    subprocess.run(["sudo", "pkill", "-9", "-f", "wfica"], capture_output=True)
    subprocess.run(["sudo", "pkill", "-9", "-f", "Xvfb :99"], capture_output=True)
    print("RENDER torn down Xvfb/wfica (VPN untouched)")
