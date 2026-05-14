"""HTTP sidecar for the TS LangGraph.

The TS deposit-graph (src/winin/deposit-graph.ts) is the single orchestrator
for Winin deposits. Citrix automation is vision-driven and inherently
coarse-grained — you cannot pause the vision agent mid-canvas to do
side work and resume — so this server exposes 4 coarse endpoints rather
than mirroring the TS graph's per-step contract.

Endpoints
─────────
POST /verify       — phone-only customer lookup + compliance reads.
POST /deposit      — irreversible IWCS write. Pattern B on the TS side
                     (no retry; ambiguity surfaces via the response).
POST /voucher      — Manage Vouchers → Add new. Post-deposit, separate.
POST /role-check   — startup health check: operator role visibility.
GET  /healthz      — sidecar + Citrix session liveness.

Session + threading model
─────────────────────────
A single ``CitrixClient`` is held across requests (the Python module
explicitly amortizes the StoreFront login across many ``verify_customer``
/ ``deposit`` calls). All Playwright operations run inside a SINGLE
dedicated worker thread (`_pw_thread`) — Playwright's sync API is bound
to the thread that started it, so calling it from arbitrary FastAPI
threadpool workers fails with "Playwright Sync API inside the asyncio
loop". The route handlers push closures onto `_pw_requests` and block on
a private response queue (regular threading.Queue, no asyncio).

This also serializes all Citrix operations naturally — one worker thread,
one queue, no concurrent canvas mutation. Throughput is intentionally
~1 deposit at a time, matching Carlos's manual workflow and the per-
customer lock in the TS graph upstream.

Discovered 2026-05-14 via end-to-end dry-run against revision
cao-agent-platform-00053-6gz, which exposed the Playwright thread-
affinity issue under FastAPI's default threadpool.

Auth
────
Bearer token in the ``Authorization`` header. The token must match
``WININ_SIDECAR_TOKEN`` env var (set on both sidecar and TS service).
This is a private VPC-only service — the token is defense-in-depth in
case the firewall is misconfigured. Reject every call with a missing
or mismatched token; never log the token value.
"""
from __future__ import annotations

import logging
import os
import queue
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Callable, Optional, TypeVar

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, ConfigDict

from .citrix_client import (
    CitrixClient, CitrixError, WriteOperationDisabled,
    wallet_compliance_block,
)
from .config import Config, ConfigError

log = logging.getLogger(__name__)


# ─── singleton state + dedicated Playwright worker thread ───────────────────
#
# Playwright's sync API is bound to the thread that called
# sync_playwright().start() — calling its methods from any other thread
# fails. FastAPI sync handlers run in a threadpool that spawns multiple
# worker threads across requests, so we cannot just touch the CitrixClient
# from a route handler directly.
#
# Mitigation (discovered 2026-05-14): a SINGLE dedicated worker thread
# owns all Playwright operations. FastAPI handlers push closures onto a
# queue and block on a response queue — both regular threading.Queue
# objects, no asyncio involvement. The handler thread doesn't touch
# Playwright at all; the worker thread doesn't touch HTTP at all.
#
# This also implicitly serializes all Citrix operations (one worker,
# one queue) — equivalent to the old threading.Lock approach but
# structurally enforced.

_T = TypeVar("_T")

_pw_requests: "queue.Queue[Optional[tuple[Callable, queue.Queue]]]" = queue.Queue()
_client: Optional[CitrixClient] = None
_client_started_at: float = 0.0
_config: Optional[Config] = None


def _get_config() -> Config:
    """Cheap to call from any thread — no Playwright involvement."""
    global _config
    if _config is None:
        _config = Config.from_env()
    return _config


def _build_client_in_pw_thread() -> CitrixClient:
    """Construct + open the CitrixClient. MUST run inside the worker
    thread because Playwright's sync API is thread-bound."""
    global _client, _client_started_at
    if _client is not None:
        return _client
    cfg = _get_config()
    screenshots_dir = (
        Path(os.environ["WININ_SCREENSHOTS_DIR"]).expanduser()
        if os.environ.get("WININ_SCREENSHOTS_DIR")
        else None
    )
    c = CitrixClient(
        cfg.storefront_url,
        cfg.storefront_user,
        cfg.storefront_pass,
        headless=cfg.citrix_headless,
        insecure=cfg.storefront_insecure,
        screenshots_dir=screenshots_dir,
        read_only=not cfg.execute_enabled,
        store_path=cfg.storefront_store_path,
    )
    c.open()
    _client = c
    _client_started_at = time.time()
    log.info("CitrixClient opened (read_only=%s, headless=%s, store=%s)",
             not cfg.execute_enabled, cfg.citrix_headless, cfg.storefront_store_path)
    return _client


def _pw_worker() -> None:
    """The Playwright thread. Reads jobs off the queue forever.

    Pulls (fn, response_queue) tuples; calls fn() in this thread; posts
    ('ok', result) or ('err', exception) on the response queue. A None
    job is the shutdown sentinel (from the FastAPI lifespan stop).
    """
    log.info("Playwright worker thread started")
    while True:
        item = _pw_requests.get()
        if item is None:
            log.info("Playwright worker received shutdown sentinel")
            return
        fn, resp_q = item
        try:
            resp_q.put(("ok", fn()))
        except BaseException as exc:    # noqa: BLE001 — surface every failure to the requester
            resp_q.put(("err", exc))


_pw_thread = threading.Thread(target=_pw_worker, name="playwright", daemon=True)
_pw_thread.start()


def _pw_call(fn: Callable[[], _T]) -> _T:
    """Run `fn` inside the dedicated Playwright thread and return its result.

    The FastAPI handler thread blocks on `_resp.get()`, which is a regular
    threading.Queue — NO asyncio involvement, so Playwright's "running
    loop" check sees nothing and the sync API is happy. Exceptions raised
    inside `fn` are re-raised here.
    """
    resp: "queue.Queue[tuple[str, object]]" = queue.Queue(maxsize=1)
    _pw_requests.put((fn, resp))
    status, payload = resp.get()
    if status == "err":
        raise payload   # type: ignore[misc]
    return payload      # type: ignore[return-value]


def _close_client_in_pw_thread() -> None:
    global _client
    if _client is not None:
        try:
            _client.close()
        except Exception as err:
            log.warning("error closing CitrixClient: %s", err)
        finally:
            _client = None


def _close_client() -> None:
    """Tell the worker thread to close the client + exit. Called from
    the FastAPI lifespan shutdown."""
    try:
        _pw_call(_close_client_in_pw_thread)
    except Exception as err:
        log.warning("close path failed: %s", err)
    _pw_requests.put(None)   # shutdown sentinel


# ─── request/response models ─────────────────────────────────────────────────

class VerifyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    phone: str = Field(..., min_length=1)


class WalletResponse(BaseModel):
    """Mirrors workers/winin-citrix/src/winin_worker/citrix_client.py::WalletRecord.

    Field names use snake_case in the wire protocol so the Python dataclass
    serializes straight through; the TS side normalizes to camelCase on receipt.
    A computed ``compliance_block`` field is included so the TS graph can
    refuse a deposit without re-implementing the compliance gate in TS.
    """
    phone:               str
    customer:            Optional[str]
    balance:             Optional[float]
    account_status:      Optional[str] = None
    can_log_on:          Optional[bool] = None
    excluded_areas:      Optional[str] = None
    suspension:          Optional[str] = None
    failed_clawbacks:    Optional[str] = None
    verification_state:  Optional[str] = None
    language:            Optional[str] = None
    compliance_block:    Optional[str] = None   # non-null = refuse this customer


class DepositRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    phone:         str   = Field(..., min_length=1)
    amount:        float = Field(..., gt=0)
    note:          Optional[str] = None
    external_ref:  Optional[str] = None
    max_amount:    Optional[float] = Field(None, gt=0)
    screenshot:    Optional[str]   = None   # filename hint, written under WININ_SCREENSHOTS_DIR


class DepositResponse(BaseModel):
    phone:           str
    amount:          float
    balance_before:  Optional[float]
    balance_after:   Optional[float]
    ledger_ref:      Optional[str]
    evidence_path:   Optional[str]
    error:           Optional[str]


class VoucherRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    phone:         str   = Field(..., min_length=1)
    voucher_type:  str   = Field(..., min_length=1)
    amount:        float = Field(..., gt=0)
    description:   str   = ""
    note:          Optional[str] = None
    screenshot:    Optional[str] = None


class VoucherResponse(BaseModel):
    phone:              str
    voucher_type:       str
    amount:             float
    submitted:          bool
    confirmation_text:  Optional[str]
    evidence_path:      Optional[str]
    error:              Optional[str]


class RoleCheckRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    test_phone: str = Field(..., min_length=1)


class RoleCheckResponse(BaseModel):
    ok:                       bool
    adjust_balance_visible:   bool
    manage_vouchers_visible:  bool
    notes:                    str
    error:                    Optional[str]


class HealthResponse(BaseModel):
    ok:               bool
    session_state:    str        # 'cold' | 'warm'
    uptime_seconds:   float
    execute_enabled:  bool
    store_path:       str
    operator_nickname: str


# ─── lifespan + app ──────────────────────────────────────────────────────────

@asynccontextmanager
async def _lifespan(app: FastAPI):
    """FastAPI lifespan — close the Citrix client on shutdown.

    We don't pre-open the client at startup: that would block ``uvicorn``
    until StoreFront login completes (10–20 s), making the systemd-managed
    service appear to fail its initial healthcheck. Lazy-open on the first
    real request is the cheap correct behavior — ``/healthz`` returns
    ``session_state='cold'`` until then.
    """
    try:
        # Validate config at startup; cheap and surfaces missing env vars
        # immediately rather than on the first deposit.
        _get_config()
        yield
    finally:
        _close_client()


app = FastAPI(
    title="Winin Citrix Sidecar",
    version="1.0.0",
    description="Coarse-grained HTTP API for IWCS automation. Owns the warm Citrix session.",
    lifespan=_lifespan,
)


# ─── auth ────────────────────────────────────────────────────────────────────

def _check_auth(authorization: Optional[str]) -> None:
    """Validate the bearer token. Always raise the same error shape so
    a probe can't distinguish 'wrong token' from 'no token configured'."""
    expected = os.environ.get("WININ_SIDECAR_TOKEN")
    if not expected:
        # Fail-closed: if the operator forgot to set the token, refuse all
        # requests rather than serve unauthenticated.
        raise HTTPException(status_code=503, detail="sidecar token not configured")
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="missing bearer token")
    token = authorization.removeprefix("Bearer ").strip()
    # Constant-time compare to defeat timing oracles.
    import hmac as _hmac
    if not _hmac.compare_digest(token, expected):
        raise HTTPException(status_code=401, detail="invalid bearer token")


# ─── endpoints ───────────────────────────────────────────────────────────────

@app.get("/healthz", response_model=HealthResponse)
def healthz() -> HealthResponse:
    """Unauthenticated liveness probe. Reveals only structural state —
    no customer data, no credentials. Safe for k8s/uptime monitors."""
    cfg = _get_config()
    return HealthResponse(
        ok=True,
        session_state="warm" if _client is not None else "cold",
        uptime_seconds=(time.time() - _client_started_at) if _client_started_at else 0.0,
        execute_enabled=cfg.execute_enabled,
        store_path=cfg.storefront_store_path,
        operator_nickname=cfg.operator_nickname,
    )


@app.post("/verify", response_model=WalletResponse)
def verify(
    req: VerifyRequest,
    authorization: Optional[str] = Header(default=None),
) -> WalletResponse:
    """Phone-only customer lookup. Returns the wallet banner fields AND
    the precomputed compliance refusal reason (or null if the customer
    is clear to deposit). The TS graph consumes ``compliance_block`` as
    a fast-fail: any non-null value short-circuits the deposit flow."""
    _check_auth(authorization)

    def _do() -> object:
        client = _build_client_in_pw_thread()
        shot = f"verify_{req.phone}.png" if client.screenshots_dir else None
        return client.verify_customer(req.phone, screenshot=shot)

    try:
        wallet = _pw_call(_do)   # type: ignore[assignment]
    except CitrixError as err:
        log.warning("verify: CitrixError for phone=%s: %s", req.phone, err)
        raise HTTPException(status_code=502, detail=f"citrix error: {err}") from err
    except Exception as err:
        log.exception("verify: unexpected error for phone=%s: %s", req.phone, err)
        raise HTTPException(status_code=500, detail=f"internal error: {err}") from err

    # Compute compliance block on the server side — both endpoints (this
    # and /deposit) consult the same gate function, so behavior is
    # consistent. ``compliance_block`` is None on a clear customer.
    block = wallet_compliance_block(wallet) if wallet.customer is not None else None
    return WalletResponse(
        phone=wallet.phone,
        customer=wallet.customer,
        balance=wallet.balance,
        account_status=wallet.account_status,
        can_log_on=wallet.can_log_on,
        excluded_areas=wallet.excluded_areas,
        suspension=wallet.suspension,
        failed_clawbacks=wallet.failed_clawbacks,
        verification_state=wallet.verification_state,
        language=wallet.language,
        compliance_block=block,
    )


@app.post("/deposit", response_model=DepositResponse)
def deposit(
    req: DepositRequest,
    authorization: Optional[str] = Header(default=None),
) -> DepositResponse:
    """Execute one IWCS Adjust Balance deposit. This is the only
    irreversible operation; the TS side wraps it in Pattern B (no
    retry, post-condition verify by re-reading the balance). HTTP 200
    means the response body is meaningful — semantic failure is carried
    in the ``error`` field, NOT in the HTTP status."""
    _check_auth(authorization)
    cfg = _get_config()
    if not cfg.execute_enabled:
        # Match the TS-side D9 posture exactly: refuse before touching IWCS.
        return DepositResponse(
            phone=req.phone, amount=req.amount,
            balance_before=None, balance_after=None,
            ledger_ref=None, evidence_path=None,
            error="execute disabled — WININ_EXECUTE_ENABLED is false on the sidecar",
        )
    max_amount = req.max_amount if req.max_amount is not None else cfg.max_deposit_amount

    def _do() -> object:
        client = _build_client_in_pw_thread()
        return client.deposit(
            req.phone, req.amount,
            note=req.note,
            external_ref=req.external_ref,
            screenshot=req.screenshot,
            max_amount=max_amount,
        )

    try:
        outcome = _pw_call(_do)   # type: ignore[assignment]
    except WriteOperationDisabled as err:
        # Belt-and-suspenders for the case where the client was constructed
        # read-only and a config change wasn't followed by a restart.
        return DepositResponse(
            phone=req.phone, amount=req.amount,
            balance_before=None, balance_after=None,
            ledger_ref=None, evidence_path=None,
            error=f"write disabled: {err}",
        )
    except ValueError as err:
        raise HTTPException(status_code=400, detail=str(err)) from err
    except CitrixError as err:
        log.warning("deposit: CitrixError for phone=%s: %s", req.phone, err)
        raise HTTPException(status_code=502, detail=f"citrix error: {err}") from err
    except Exception as err:
        log.exception("deposit: unexpected error for phone=%s: %s", req.phone, err)
        raise HTTPException(status_code=500, detail=f"internal error: {err}") from err

    return DepositResponse(
        phone=outcome.phone,
        amount=outcome.amount,
        balance_before=outcome.balance_before,
        balance_after=outcome.balance_after,
        ledger_ref=outcome.ledger_ref,
        evidence_path=str(outcome.evidence_path) if outcome.evidence_path else None,
        error=outcome.error,
    )


@app.post("/voucher", response_model=VoucherResponse)
def voucher(
    req: VoucherRequest,
    authorization: Optional[str] = Header(default=None),
) -> VoucherResponse:
    """Issue a voucher (Manage Vouchers → Add new). Post-deposit;
    semantic failures stay in the response body. The customer must
    already be in IWCS context from a prior /verify or /deposit on
    this same warm session (CitrixClient.issue_voucher's invariant)."""
    _check_auth(authorization)
    cfg = _get_config()
    if not cfg.execute_enabled:
        return VoucherResponse(
            phone=req.phone, voucher_type=req.voucher_type, amount=req.amount,
            submitted=False, confirmation_text=None, evidence_path=None,
            error="execute disabled — WININ_EXECUTE_ENABLED is false on the sidecar",
        )

    def _do() -> object:
        client = _build_client_in_pw_thread()
        return client.issue_voucher(
            req.phone, req.voucher_type, req.amount,
            description=req.description,
            note=req.note,
            screenshot=req.screenshot,
        )

    try:
        outcome = _pw_call(_do)   # type: ignore[assignment]
    except WriteOperationDisabled as err:
        return VoucherResponse(
            phone=req.phone, voucher_type=req.voucher_type, amount=req.amount,
            submitted=False, confirmation_text=None, evidence_path=None,
            error=f"write disabled: {err}",
        )
    except ValueError as err:
        raise HTTPException(status_code=400, detail=str(err)) from err
    except CitrixError as err:
        log.warning("voucher: CitrixError for phone=%s type=%s: %s",
                    req.phone, req.voucher_type, err)
        raise HTTPException(status_code=502, detail=f"citrix error: {err}") from err
    except Exception as err:
        log.exception("voucher: unexpected error for phone=%s type=%s: %s",
                      req.phone, req.voucher_type, err)
        raise HTTPException(status_code=500, detail=f"internal error: {err}") from err

    return VoucherResponse(
        phone=outcome.phone,
        voucher_type=outcome.voucher_type,
        amount=outcome.amount,
        submitted=outcome.submitted,
        confirmation_text=outcome.confirmation_text,
        evidence_path=str(outcome.evidence_path) if outcome.evidence_path else None,
        error=outcome.error,
    )


@app.post("/role-check", response_model=RoleCheckResponse)
def role_check(
    req: RoleCheckRequest,
    authorization: Optional[str] = Header(default=None),
) -> RoleCheckResponse:
    """G-4 operator-role probe. Read-only — runs even when execute is
    disabled, because the answer to 'can this bot actually deposit?'
    is independent of whether the kill switch is flipped."""
    _check_auth(authorization)

    def _do() -> object:
        client = _build_client_in_pw_thread()
        return client.verify_operator_role(req.test_phone)

    try:
        outcome = _pw_call(_do)   # type: ignore[assignment]
    except Exception as err:
        log.exception("role-check: unexpected error: %s", err)
        raise HTTPException(status_code=500, detail=f"internal error: {err}") from err

    return RoleCheckResponse(
        ok=outcome.ok,
        adjust_balance_visible=outcome.adjust_balance_visible,
        manage_vouchers_visible=outcome.manage_vouchers_visible,
        notes=outcome.notes,
        error=outcome.error,
    )


# ─── ConfigError surfacing ───────────────────────────────────────────────────

@app.exception_handler(ConfigError)
async def _config_error_handler(_req: Request, exc: ConfigError) -> JSONResponse:
    """Render Config validation errors as 503 with the operator-actionable
    message intact. Distinct from 500 so monitors can alert specifically
    on misconfiguration."""
    log.error("config error: %s", exc)
    return JSONResponse(status_code=503, content={"detail": str(exc)})
