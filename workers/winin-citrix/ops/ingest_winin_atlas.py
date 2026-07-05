#!/usr/bin/env python3
"""Ingest the IWCS UI atlas census into a LOCAL-ONLY LanceDB table.

Each row = one surveyed screenshot, TAGGED with:
  screen_key, state, purpose (narrative), url/title, click coordinates
  (fields+buttons), region rects, the durable local path to the UNREDACTED
  frame, and a description embedding — so the RPA / a LangGraph node can
  reference "which screen issues a voucher and where is Save" by key OR by
  semantic query.

Ground truth (no invented data):
  - docs/sportsbook/iwcs-coords.json      per-screen url/title/fields/xy census
  - docs/sportsbook/iwcs-ui-atlas.md      purpose narrative per screen
  - docs/sportsbook/iwcs-coords.prod.json region rects (calibrated + live-todo)
  - /tmp/winin-ops/atlas/*.png            the 1920x1080 unredacted census frames

PII / SAFETY: the frames contain real customer data (name/email/DOB). Per the
operator's decision they are stored FULL, UNREDACTED, but LOCAL-ONLY: the table
lives in a SEPARATE store that the Proton sync never touches. Frames are copied
out of the volatile /tmp into that store so a reboot can't lose them.
"""
from __future__ import annotations

import hashlib
import json
import os
import pathlib
import shutil
import struct
import sys
from copy import deepcopy
from datetime import datetime, timezone

# ── paths ────────────────────────────────────────────────────────────────────
WORKER = pathlib.Path(__file__).resolve().parent.parent
DOCS = WORKER / "docs" / "sportsbook"
COORDS = json.loads((DOCS / "iwcs-coords.json").read_text())
PROD = json.loads((DOCS / "iwcs-coords.prod.json").read_text())
ATLAS_MD = (DOCS / "iwcs-ui-atlas.md").read_text()
FRAMES_SRC = pathlib.Path(os.environ.get("WININ_ATLAS_SRC", "/tmp/winin-ops/atlas"))

# LOCAL-ONLY private store — deliberately NOT under the Proton-synced
# /mnt/projects/hivemind-lancedb.
PRIVATE_URI = os.environ.get("WININ_ATLAS_URI", "/mnt/projects/hivemind-lancedb-private")
FRAMES_DST = pathlib.Path(PRIVATE_URI) / "atlas-frames"
TABLE = "winin_ui_atlas"

# embedder lives in the hivemind uv project; its marker must go to OUR store
os.environ["HIVEMIND_URI"] = PRIVATE_URI
os.environ.setdefault("HIVEMIND_EMBEDDER", "voyage")  # avoid silent Qwen/VRAM path
sys.path.insert(0, "/mnt/projects/dev/hivemind")

# ── which census frame depicts which screen/state (curated; skips dup/verify) ─
FRAME_MAP = [
    ("01-login.png",                 "login",            "login form",                                          False),
    ("03b-landing-clean.png",        "customer_search",  "landing search form (unscrolled)",                    False),
    ("04-search-expanded.png",       "customer_search",  "search form, all collapsible groups expanded (top)",  False),
    ("05-search-expanded-lower.png", "customer_search",  "search form expanded (lower groups + Search/Clear)",  False),
    ("06-search-results.png",        "search_results",   "results list (row-open icon + columns)",              False),
    ("07-customer-profile.png",      "customer_profile", "customer details/profile + action button row",        False),
    ("09-wallet-menu.png",           "customer_profile", "Wallet hover-dropdown menu open",                     False),
    ("10-adjust-balance.png",        "adjust_balance",   "Adjust balance form, initial load",                   True),
    ("11-txnclass-options.png",      "adjust_balance",   "Transaction class dropdown open (Payment/Financial adjustment)", True),
    ("12-txntype-options.png",       "adjust_balance",   "Transaction type dropdown open",                      True),
    ("13-finadj-form.png",           "adjust_balance",   "Financial-adjustment DEPOSIT form (RPA core layout)", True),
    ("14-finadj-types.png",          "adjust_balance",   "Transaction type options under Financial adjustment (MFCM deposit)", True),
    ("16-manage-vouchers.png",       "manage_vouchers",  "Manage vouchers list + date filter + Add new",        True),
    ("19-voucher-new.png",           "manage_vouchers",  "Add-new voucher issue form (type/amount/desc/expiry/reason/Save)", True),
    ("20-voucher-types.png",         "manage_vouchers",  "Voucher type dropdown options (incl. FTDM 2026)",     True),
]

# Frames that show the Financial-adjustment DEPOSIT form (bank row dropped) — these
# rows must carry the shifted deposit_layout coords, NOT the bank-present `fields`.
DEPOSIT_LAYOUT_FRAMES = {"13-finadj-form.png", "14-finadj-types.png"}


def png_size(path: pathlib.Path) -> tuple[int, int]:
    with open(path, "rb") as fh:
        head = fh.read(26)
    if head[:8] == b"\x89PNG\r\n\x1a\n" and head[12:16] == b"IHDR":
        return struct.unpack(">II", head[16:24])
    return (0, 0)


def screen_purpose(key: str) -> str:
    """Pull the narrative block for the '## Screen: key' header from the atlas doc."""
    lines = ATLAS_MD.splitlines()
    grab, out = False, []
    for ln in lines:
        if ln.startswith("## "):
            if grab:
                break
            grab = ln.startswith("## Screen:") and f"`{key}`" in ln
            if grab:
                out.append(ln)
            continue
        if grab:
            out.append(ln)
    return "\n".join(out).strip()


def regions_for(key: str) -> dict:
    """Region rects (calibrated) + live-todo names relevant to this screen."""
    todo = (PROD.get("_meta", {}).get("regions_todo") or {})
    want_prefix = "voucher_" if key == "manage_vouchers" else None
    cal, live = {}, {}
    for k, v in PROD.items():
        if not k.endswith("_region"):
            continue
        is_voucher = k.startswith("voucher_")
        if key == "manage_vouchers" and not is_voucher:
            continue
        if key == "adjust_balance" and is_voucher:
            continue
        if key not in ("manage_vouchers", "adjust_balance"):
            continue
        cal[k] = v
    for k in todo:
        is_voucher = k.startswith("voucher_")
        if key == "manage_vouchers" and is_voucher:
            live[k] = todo[k]
        elif key == "adjust_balance" and not is_voucher:
            live[k] = todo[k]
    return {"calibrated": cal, "live_only": live}


def element_labels(scr: dict) -> list[str]:
    out = []
    for grp in ("fields", "filter", "issue_form", "actions", "columns_x"):
        v = scr.get(grp)
        if isinstance(v, dict):
            out.extend(v.keys())
    return out


def build_rows() -> list[dict]:
    now = datetime.now(timezone.utc)
    host = os.uname().nodename
    FRAMES_DST.mkdir(parents=True, exist_ok=True)
    rows = []

    # a single global row for the constant chrome/nav/context-tab coordinates
    gsrc = FRAMES_SRC / "03b-landing-clean.png"
    if gsrc.exists():
        gdst = FRAMES_DST / gsrc.name
        shutil.copy2(gsrc, gdst)
        w, h = png_size(gdst)
        gcoords = {k: COORDS[k] for k in ("chrome", "context_tabs", "nav") if k in COORDS}
        gtext = ("IWCS global chrome/navigation (constant across screens): "
                 "browser url/back/reload, top-right role tabs "
                 "(Customer services/Admin/AML view/Logout), blue main nav "
                 "(Search/Profile/Wallet/Products/Logs). " + json.dumps(gcoords))
        rows.append(dict(
            id="iwcs:_global", screen_key="_global", state="global chrome + nav",
            url="", title="Global chrome/nav (all screens)",
            purpose="Constant browser chrome, top-right role switchers, and blue main nav bar. "
                    "Nav idiom: hover a nav label to OPEN its dropdown, then glide to the item and click.",
            is_rpa_core=False, image_path=str(gdst), image_sha256=_sha(gdst),
            width=w, height=h, elements_json=json.dumps(list(gcoords)),
            coords_json=json.dumps(gcoords), regions_json="{}", text=gtext,
            created_at=now, source_machine=host,
        ))

    for fname, key, state, core in FRAME_MAP:
        src = FRAMES_SRC / fname
        if not src.exists():
            print(f"  !! missing frame {fname} — skipped")
            continue
        dst = FRAMES_DST / fname
        shutil.copy2(src, dst)
        w, h = png_size(dst)
        scr = deepcopy(COORDS["screens"].get(key, {}))
        if key == "adjust_balance":
            dl = scr.get("deposit_layout")
            if fname in DEPOSIT_LAYOUT_FRAMES and dl:
                for fld, xy in dl.items():
                    if fld.startswith("_"):
                        continue
                    if fld in scr.get("fields", {}):
                        scr["fields"][fld]["xy"] = xy
                scr["fields"].pop("bank_account", None)  # dropped under Financial adjustment
                scr["_layout"] = "financial_adjustment_deposit (bank row dropped; these ARE the RPA deposit coords)"
            else:
                scr["_layout"] = "bank_present_initial (Payment/pre-select layout — NOT the deposit coords; see deposit_layout)"
        purpose = screen_purpose(key)
        regs = regions_for(key)
        labels = element_labels(scr)
        text = (f"IWCS screen '{key}' — {state}. URL {scr.get('url','')}. "
                f"Title: {scr.get('title','')}. "
                f"Purpose: {purpose[:900]} "
                f"Interactive elements (click targets): {', '.join(labels)}. "
                f"{'RPA CORE screen. ' if core else ''}"
                f"Calibrated read regions: {', '.join(regs['calibrated'])}. "
                f"Live-only regions (fail-closed until supervised pass): {', '.join(regs['live_only'])}.")
        rows.append(dict(
            id=f"iwcs:{key}:{fname}", screen_key=key, state=state,
            url=scr.get("url", ""), title=scr.get("title", ""),
            purpose=purpose, is_rpa_core=core, image_path=str(dst),
            image_sha256=_sha(dst), width=w, height=h,
            elements_json=json.dumps(scr, ensure_ascii=False),
            coords_json=json.dumps(scr, ensure_ascii=False),
            regions_json=json.dumps(regs, ensure_ascii=False),
            text=text, created_at=now, source_machine=host,
        ))
    return rows


def _sha(p: pathlib.Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def main():
    import lancedb
    import pyarrow as pa
    import embedder as emb

    rows = build_rows()
    if not rows:
        print("no frames found under", FRAMES_SRC, "— aborting (fail closed)")
        sys.exit(2)
    print(f"prepared {len(rows)} tagged rows; frames copied to {FRAMES_DST}")

    backend = emb.get()
    vecs = backend.embed([r["text"] for r in rows], input_type="document")
    dim = len(vecs[0])
    model = getattr(emb, "active_model", lambda: getattr(backend, "backend", "unknown"))()
    for r, v in zip(rows, vecs):
        r["embedding"] = v
        r["model"] = model
    print(f"embedded via {getattr(backend,'backend','?')} dim={dim} model={model}")

    schema = pa.schema([
        pa.field("id", pa.string()), pa.field("screen_key", pa.string()),
        pa.field("state", pa.string()), pa.field("url", pa.string()),
        pa.field("title", pa.string()), pa.field("purpose", pa.string()),
        pa.field("is_rpa_core", pa.bool_()), pa.field("image_path", pa.string()),
        pa.field("image_sha256", pa.string()), pa.field("width", pa.int32()),
        pa.field("height", pa.int32()), pa.field("elements_json", pa.string()),
        pa.field("coords_json", pa.string()), pa.field("regions_json", pa.string()),
        pa.field("text", pa.string()), pa.field("model", pa.string()),
        pa.field("embedding", pa.list_(pa.float32(), dim)),
        pa.field("created_at", pa.timestamp("us", tz="UTC")),
        pa.field("source_machine", pa.string()),
    ])
    db = lancedb.connect(PRIVATE_URI)
    existing = getattr(db.list_tables(), "tables", None) or list(db.list_tables())
    if TABLE in existing:
        db.drop_table(TABLE)          # idempotent rebuild
    tb = db.create_table(TABLE, schema=schema)
    tb.add(rows)
    print(f"wrote {tb.count_rows()} rows to {PRIVATE_URI}::{TABLE}")
    print("screens:", sorted({r["screen_key"] for r in rows}))


if __name__ == "__main__":
    main()
