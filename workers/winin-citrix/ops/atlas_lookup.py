#!/usr/bin/env python3
"""Reference the IWCS UI atlas (local-only winin_ui_atlas table) from a LangGraph
node or the CLI.

Two access modes:
  get(screen_key)   -> the tagged row for a screen (coords/purpose/regions/image)
  search(query, k)  -> semantically-ranked rows (needs the hivemind embedder)

Runtime note: this is a graph-authoring / reference aid. The RPA itself still
drives from the flat /etc/winin-worker/iwcs-coords.json at execution time; this
table makes the same census queryable by key OR by natural-language intent so a
LangGraph can look up "which screen issues a voucher and where is Save".

Run via the hivemind uv env, e.g.:
  cd /mnt/projects/dev/hivemind && uv run python \
    /mnt/projects/dev/cao-agent-platform/workers/winin-citrix/ops/atlas_lookup.py \
    "where do I click to issue a voucher"
"""
from __future__ import annotations

import json
import os
import sys

URI = os.environ.get("WININ_ATLAS_URI", "/mnt/projects/hivemind-lancedb-private")
TABLE = "winin_ui_atlas"


def _table():
    import lancedb
    return lancedb.connect(URI).open_table(TABLE)


def get(screen_key: str) -> dict | None:
    """Exact per-screen lookup (dependency-light: lancedb only, no embedder)."""
    rows = _table().search().where(f"screen_key = '{screen_key}'").limit(20).to_list()
    if not rows:
        return None
    core = [r for r in rows if r.get("is_rpa_core")] or rows
    # For a multi-state screen, prefer the RPA-active layout so a deposit lookup
    # never returns the bank-present initial coords (the D1 defect).
    deposit = [r for r in core if "financial_adjustment_deposit"
               in (json.loads(r.get("coords_json") or "{}").get("_layout") or "")]
    r = (deposit or core)[0]
    return _clean(r)


def search(query: str, k: int = 3) -> list[dict]:
    """Semantic lookup by intent — embeds the query with the hivemind embedder."""
    os.environ["HIVEMIND_URI"] = URI
    sys.path.insert(0, "/mnt/projects/dev/hivemind")
    import embedder as emb
    qv = emb.get().embed([query], input_type="query")[0]
    rows = _table().search(qv).limit(k).to_list()
    return [_clean(r) for r in rows]


def _clean(r: dict) -> dict:
    out = {kk: r.get(kk) for kk in (
        "id", "screen_key", "state", "url", "title", "purpose",
        "is_rpa_core", "image_path", "width", "height")}
    out["coords"] = json.loads(r.get("coords_json") or "{}")
    out["regions"] = json.loads(r.get("regions_json") or "{}")
    if "_distance" in r:
        out["_distance"] = round(float(r["_distance"]), 4)
    return out


def _print(rows):
    for r in rows:
        d = f"  dist={r['_distance']}" if "_distance" in r else ""
        core = " ★CORE" if r.get("is_rpa_core") else ""
        print(f"\n▸ {r['screen_key']} — {r['state']}{core}{d}")
        print(f"    url: {r['url']}")
        fields = r["coords"].get("fields") or r["coords"].get("issue_form") or {}
        if fields:
            print("    click targets:")
            for name, spec in list(fields.items())[:12]:
                xy = spec.get("xy") if isinstance(spec, dict) else spec
                print(f"      - {name:22} {xy}")
        cal = r["regions"].get("calibrated") or {}
        if cal:
            print(f"    calibrated read regions: {', '.join(cal)}")
        print(f"    image: {r['image_path']}")


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("usage: atlas_lookup.py <screen_key | natural-language query>")
        sys.exit(1)
    arg = " ".join(sys.argv[1:])
    exact = get(arg)
    if exact:
        print(f"[exact screen_key match: {arg}]")
        _print([exact])
    else:
        print(f"[semantic search: {arg!r}]")
        _print(search(arg, k=3))
