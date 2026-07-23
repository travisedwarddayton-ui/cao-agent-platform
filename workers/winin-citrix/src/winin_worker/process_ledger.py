"""Winin process ledger — append-only, per-node state + artifact log in the CAO
lakehouse (table ``winin_process_ledger``).

Turns the RPA graph from a blackbox into studyable data: every node/step records
its inputs, outputs, expectations, status, timing, and screenshot artifact(s).
One denormalised table — the log is append-only (rows are written once, never
updated), so there are no change anomalies for normalisation to prevent, and
LanceDB is columnar so the inline image blobs never slow a metadata query.

Two ways to log:
  • ``run_traced(graph, compiled, initial)`` — stream a compiled LangGraph and log
    each node with a post-node screenshot. NO change to the graph builders.
  • ``traced(graph)`` — a node decorator, for when you wire logging into a builder.
"""
from __future__ import annotations

import datetime
import functools
import hashlib
import io
import json
import logging
import os
import time
from typing import Any, Optional

LAKEHOUSE_CAO = os.environ.get(
    "WININ_LAKEHOUSE_CAO", "/mnt/projects/Deathstar-Lakehouse/lance/CAO")
TABLE = "winin_process_ledger"
log = logging.getLogger(__name__)

# Non-serialisable / noisy state keys never logged (live handles, injected stores).
_SKIP_KEYS = {"page", "reader", "_dup_store", "_sync_fn", "_net_store",
              "_run_id", "_seq", "screenshots"}


def _now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def _new_run_id() -> str:
    return "run-" + hashlib.sha256(f"{time.time()}".encode()).hexdigest()[:12]


def _table():
    import lancedb
    return lancedb.connect(LAKEHOUSE_CAO).open_table(TABLE)


def _png_dims(data: bytes) -> tuple[int, int]:
    try:
        from PIL import Image
        im = Image.open(io.BytesIO(data))
        return int(im.width), int(im.height)
    except Exception:
        return 0, 0


def _json_safe(state: Optional[dict]) -> dict:
    """A JSON-serialisable snapshot of a graph state: skip live handles, coerce
    the rest, truncate anything huge."""
    out: dict = {}
    for k, v in (state or {}).items():
        if k in _SKIP_KEYS or (isinstance(k, str) and k.startswith("_")):
            continue
        try:
            json.dumps(v)
            out[k] = v
        except (TypeError, ValueError):
            out[k] = repr(v)[:300]
    return out


def capture(state: Optional[dict]) -> Optional[bytes]:
    """Screenshot the live page from ``state['page']`` (None if unavailable)."""
    page = (state or {}).get("page")
    if page is None:
        return None
    try:
        return page.screenshot(full_page=False)
    except Exception as err:  # pragma: no cover
        log.warning("process_ledger: screenshot failed: %s", err)
        return None


def log_step(*, run_id: str, seq: int, graph: str, node: str,
             state_in: Optional[dict] = None, state_out: Optional[dict] = None,
             expectations: str = "", status: str = "ok", error: Any = None,
             started_at: Optional[float] = None, finished_at: Optional[float] = None,
             artifacts: Optional[list] = None, read_backend: Optional[str] = None) -> str:
    """Write ONE step row (idempotent on entry_id). ``artifacts`` is a list of PNG
    bytes or dicts {bytes, kind, source}."""
    t1 = finished_at if finished_at is not None else time.time()
    t0 = started_at if started_at is not None else t1
    blobs: list[bytes] = []
    meta: list[dict] = []
    for a in (artifacts or []):
        data = a if isinstance(a, (bytes, bytearray)) else (a or {}).get("bytes")
        if not data:
            continue
        w, h = _png_dims(data)
        blobs.append(bytes(data))
        meta.append({"kind": (a.get("kind") if isinstance(a, dict) else "screenshot"),
                     "mime": "image/png", "w": w, "h": h,
                     "sha256": hashlib.sha256(data).hexdigest()[:16],
                     "source": (a.get("source") if isinstance(a, dict) else None)})
    ctx = state_out or state_in or {}
    row = {
        "entry_id": f"{run_id}:{seq}:{node}", "run_id": run_id, "seq": int(seq),
        "graph": graph, "node": node,
        "phone": str(ctx.get("phone") or ""), "customer": str(ctx.get("customer") or ""),
        "idempotency_key": str(ctx.get("idempotency_key") or ""),
        "inputs": json.dumps(_json_safe(state_in)),
        "outputs": json.dumps(_json_safe(state_out)),
        "expectations": expectations or "",
        "status": status, "error": str(error or ""),
        "read_backend": read_backend or os.environ.get("WININ_READ_BACKEND", "ocr"),
        "started_at": float(t0), "finished_at": float(t1),
        "duration_ms": int(max(0.0, t1 - t0) * 1000),
        "artifact_count": len(blobs), "artifacts": blobs,
        "artifact_meta": json.dumps(meta), "ts": _now_iso(),
    }
    try:
        _table().merge_insert("entry_id").when_matched_update_all() \
            .when_not_matched_insert_all().execute([row])
    except Exception as err:  # never fail the RPA because logging hiccuped
        log.error("process_ledger write failed for %s: %s", row["entry_id"], err)
    return row["entry_id"]


def run_traced(graph: str, compiled: Any, initial: dict, *,
               expectations: Optional[dict] = None,
               screenshots: bool = True) -> dict:
    """Run a compiled LangGraph via .stream(), logging each node to the ledger with
    a post-node screenshot. Non-invasive — the graph builder is untouched. Returns
    the final accumulated state."""
    run_id = _new_run_id()
    exp = expectations or {}
    state = dict(initial)
    seq, last = 0, time.time()
    for chunk in compiled.stream(initial):
        for node, delta in (chunk or {}).items():
            now = time.time()
            before = dict(state)
            state = {**state, **(delta or {})}
            png = capture(state) if screenshots else None
            log_step(run_id=run_id, seq=seq, graph=graph, node=node,
                     state_in=before, state_out=(delta or {}),
                     expectations=exp.get(node, ""),
                     status=("error" if (delta or {}).get("error") else "ok"),
                     error=(delta or {}).get("error"),
                     started_at=last, finished_at=now,
                     artifacts=([{"bytes": png}] if png else []))
            seq, last = seq + 1, now
    state["_run_id"] = run_id
    return state


def _ledger_enabled() -> bool:
    return os.environ.get("WININ_PROCESS_LEDGER", "off").strip().lower() in (
        "1", "true", "yes", "on")


def instrument_builder(builder: Any, graph: str) -> Any:
    """If the process ledger is enabled (WININ_PROCESS_LEDGER), wrap the builder's
    add_node so EVERY node registered afterwards auto-logs to winin_process_ledger.
    One call per build_*_graph instruments all its nodes; no-op (zero overhead) when
    disabled. Returns the builder for chaining."""
    if not _ledger_enabled():
        return builder
    orig = builder.add_node

    def add_node(node, action=None, *a, **k):
        # langgraph forms: add_node(name, fn) and add_node(fn). Log the REGISTERED
        # node name (2-arg form), not fn.__name__ — else a function reused under two
        # node names (e.g. classify_after_retry ← classify_landing) is mislabeled.
        if action is None and callable(node):
            return orig(traced(graph)(node), *a, **k)          # name = fn.__name__
        if callable(action):
            return orig(node, traced(graph, node_name=node)(action), *a, **k)
        return orig(node, action, *a, **k)

    builder.add_node = add_node
    return builder


def traced(graph: str, *, screenshots: bool = True, node_name: Optional[str] = None):
    """Decorator to log a single LangGraph node (for wiring into a build_*_graph).
    run_id/seq are threaded through the state under _run_id/_seq. ``node_name``
    overrides fn.__name__ so a function reused under multiple node names logs under
    its registered node name."""
    def deco(fn):
        node = node_name or fn.__name__

        @functools.wraps(fn)
        def wrapper(state):
            rid = (state or {}).get("_run_id") or _new_run_id()
            state["_run_id"] = rid
            seq = int((state or {}).get("_seq", 0))
            state["_seq"] = seq + 1
            before = dict(state)
            t0 = time.time()
            try:
                out = fn(state)
            except Exception as err:
                log_step(run_id=rid, seq=seq, graph=graph, node=node, state_in=before,
                         state_out=state, status="exception", error=err,
                         started_at=t0, finished_at=time.time(),
                         artifacts=([{"bytes": capture(state)}] if screenshots else []))
                raise
            so = out if isinstance(out, dict) else state
            log_step(run_id=rid, seq=seq, graph=graph, node=node, state_in=before,
                     state_out=so, status=("error" if (so or {}).get("error") else "ok"),
                     error=(so or {}).get("error"), started_at=t0, finished_at=time.time(),
                     artifacts=([{"bytes": capture(state)}] if screenshots else []))
            return out
        return wrapper
    return deco
