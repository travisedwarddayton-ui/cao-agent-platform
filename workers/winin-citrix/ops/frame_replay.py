#!/usr/bin/env python3
"""Re-run the RPA's perception against the frames it already captured when it failed.

Why this exists
===============
`verify_match` (60.8%) and `open_result_if_list` (73.0%) carry 60% of all failures in
the system. Diagnosing them looked like it needed a live IWCS session and a lot of
luck catching the failure again.

It does not. `CAO.winin_process_ledger` stores a 1920x1080 PNG **inline** for every
node execution — not a path, the bytes — so every failing run is already a complete
10-frame filmstrip: layout normalized, search opened, phone typed, landing classified,
retry, result set verified, row opened, identity verified. 43 MB of real failures.

So the perception step can be replayed offline, against the exact pixels that were on
screen when the decision was made. No VPN, no IWCS, no money at risk, and the sample is
647 genuine failures instead of whatever could be staged.

The one rule this harness follows
=================================
It calls the PRODUCTION reader — `field_locator.read_region_cropped`, the same function
`search_subgraph._read_identity` calls — never a reimplementation. A harness that
reimplements the thing it is measuring measures the reimplementation. (Learned the hard
way on 2026-07-27: a comparison script that re-derived `analytics._cat` dropped two
branches and produced a confident wrong answer.)

Usage
=====
    ./.venv/bin/python ops/frame_replay.py name-region [limit]
        Replay the 98 "customer-name read is empty" failures. For each, re-read the
        RECORDED region, then OCR the whole frame. Distinguishes:
            REGION DRIFT   name is in the frame, but not inside the recorded box
            GENUINELY ABSENT  no name anywhere — the page had not rendered
    ./.venv/bin/python ops/frame_replay.py dump <entry_id> [out.png]
        Write one stored frame to disk so a human can look at it.
"""
from __future__ import annotations

import json
import os
import re
import sys
import tempfile

LAKE = os.environ.get("WININ_LAKEHOUSE_CAO",
                      "/mnt/projects/Deathstar-Lakehouse/lance/CAO")
LEDGER = "winin_process_ledger"


def _frame_bytes(artifacts) -> bytes | None:
    """The first PNG in an `artifacts` cell.

    LanceDB hands this back as a numpy array of bytes objects, NOT a list — an
    `isinstance(a, list)` check silently returns nothing for every row and the harness
    reports "no frames captured" while sitting on 43 MB of them. Iterate, don't
    type-check the container.
    """
    if artifacts is None:
        return None
    if isinstance(artifacts, (bytes, bytearray)):
        return bytes(artifacts)
    try:
        for x in artifacts:
            if isinstance(x, (bytes, bytearray)) and len(x) > 1000:
                return bytes(x)
    except TypeError:
        return None
    return None


def _coords(inputs: str) -> dict:
    try:
        return (json.loads(inputs) or {}).get("coords") or {}
    except Exception:
        return {}


def _load(where: str, limit: int):
    import lancedb
    tbl = lancedb.connect(LAKE).open_table(LEDGER)
    rows = tbl.search().limit(500000).to_list()
    out = [r for r in rows if where in str(r.get("error") or "")]
    return out[:limit] if limit else out


def cmd_name_region(limit: int = 0) -> int:
    """The 98 'customer-name read is empty' failures, re-read offline."""
    from PIL import Image

    from winin_worker.field_locator import read_region_cropped
    from winin_worker.search_subgraph import _NAME_READ_MIN_CONF

    rows = _load("customer-name read is empty", limit)
    print(f"replaying {len(rows)} 'name read empty' failures against stored frames\n")

    drift = absent = reread_ok = noframe = 0
    boxes: list[tuple] = []
    for r in rows:
        png = _frame_bytes(r.get("artifacts"))
        if not png:
            noframe += 1
            continue
        rect = _coords(r.get("inputs") or "{}").get("customer_name_region")
        with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as fh:
            fh.write(png)
            path = fh.name
        try:
            name = None
            if rect:
                # min_conf MUST be production's floor, not read_region_cropped's
                # default. _NAME_READ_MIN_CONF is 0.0 (64d448e measured that OCR
                # confidence does not predict correctness here); the default is
                # MIN_LABEL_CONF=0.60. Inheriting the default made this harness
                # apply a gate production had deliberately removed, so every
                # sub-0.60 read came back None and was misfiled as REGION DRIFT —
                # 101 of 101 on 2026-07-27, when re-reading at the production floor
                # actually recovers 91 of 92. That verdict sent a whole iteration
                # after a coordinate refit for a box that was already correct.
                # This is exactly the failure this module's docstring warns about:
                # a harness that measures something other than production measures
                # the wrong thing, confidently.
                name, _c, _why = read_region_cropped(
                    tuple(rect), path, min_conf=_NAME_READ_MIN_CONF)
            if name and name.strip():
                # The recorded box DOES yield a name now. The live read failed for a
                # reason that is not the geometry — timing, or a transient overlay.
                reread_ok += 1
                continue
            # Nothing in the box. Is the name anywhere in the frame at all?
            import pytesseract
            txt = pytesseract.image_to_string(Image.open(path)) or ""
            has_banner = bool(re.search(r"customer|integrated wallet|balance", txt, re.I))
            words = [w for w in re.findall(r"[A-Za-z]{3,}", txt)]
            if has_banner and len(words) > 20:
                drift += 1
                boxes.append(tuple(rect) if rect else ())
            else:
                absent += 1
        finally:
            os.unlink(path)

    total = drift + absent + reread_ok
    print(f"  re-read SUCCEEDS at the recorded box : {reread_ok:>4}  (live failure was timing, not geometry)")
    print(f"  REGION DRIFT (page rendered, box wrong): {drift:>4}")
    print(f"  GENUINELY ABSENT (page not rendered)   : {absent:>4}")
    print(f"  frames missing                          : {noframe:>4}")
    if total:
        print(f"\n  verdict: {'REGION DRIFT dominates — refit the box' if drift > absent else 'TIMING/RENDER dominates — the box is fine, the wait is not'}")
    if boxes:
        uniq = sorted(set(boxes))
        print(f"  distinct recorded boxes among drift cases: {len(uniq)} -> {uniq[:4]}")
    return 0


def cmd_dump(entry_id: str, out: str = "frame.png") -> int:
    import lancedb
    rows = lancedb.connect(LAKE).open_table(LEDGER).search().limit(500000).to_list()
    hit = next((r for r in rows if str(r.get("entry_id")) == entry_id), None)
    if not hit:
        print(f"no entry {entry_id}")
        return 1
    png = _frame_bytes(hit.get("artifacts"))
    if not png:
        print("entry has no frame")
        return 1
    with open(out, "wb") as fh:
        fh.write(png)
    print(f"{out}  {len(png):,}b  node={hit.get('node')} status={hit.get('status')}")
    print(f"error: {hit.get('error')}")
    return 0


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    cmd = sys.argv[1]
    if cmd == "name-region":
        return cmd_name_region(int(sys.argv[2]) if len(sys.argv) > 2 else 0)
    if cmd == "dump":
        return cmd_dump(sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else "frame.png")
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))
    raise SystemExit(main())
