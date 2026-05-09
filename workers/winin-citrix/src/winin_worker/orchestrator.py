"""Coordinates the full pipeline: email → verify → propose → execute → record.

Separated into three entry points so each can be invoked independently:

  run_ingest_once() — read every unprocessed email, verify in Citrix, post
                      proposals to the CAO ledger, mark emails processed.
                      Exits when done.

  run_execute_once() — fetch approved-but-not-yet-executed proposals from
                       the CAO ledger, execute each in IWCS, post the result.
                       Exits when no approved rows remain.

  run_supervisor()   — alternates the two above forever. Designed to run as
                       a systemd service on the Winin VM.
"""
from __future__ import annotations

import logging
import signal
import time
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Optional

from .cao_client      import CAOClient, CAOApiError
from .citrix_client   import CitrixClient, WalletRecord
from .coherence       import check_amount_coherence
from .config          import Config
from .promo_catalog   import lookup_voucher, voucher_amount_for
from .email_parser    import parse as parse_email, EmailParseError, ExtractedDeposit
from .email_sources   import EmailSource, EmailSourceError, FilesystemEmailSource, HttpEmailSource
from .reason_format   import format_canonical_reason

log = logging.getLogger(__name__)


# ─── helpers ─────────────────────────────────────────────────────────────────

def _email_source_from_config(cfg: Config) -> EmailSource:
    if cfg.email_source == "filesystem":
        assert cfg.email_source_path is not None   # validated in Config.from_env
        return FilesystemEmailSource(cfg.email_source_path)
    if cfg.email_source == "http":
        # Reads from CAO's /api/winin/emails/* relay using the same worker
        # token that's used for ledger POSTs. Gmail tokens stay server-side.
        return HttpEmailSource(cfg.cao_base_url, cfg.cao_worker_token)
    raise ValueError(f"unknown email source: {cfg.email_source}")


def _new_citrix_client(
    cfg:              Config,
    screenshots_dir:  Optional[Path] = None,
    *,
    read_only:        bool = True,
) -> CitrixClient:
    """Default to read-only. Execute-mode callers pass read_only=False
    (gated upstream by ``cfg.execute_enabled``).

    Ingest mode (verify_customer only) runs fine in read-only. Execute mode
    fails fast with ``WriteOperationDisabled`` if the kill switch
    (``WININ_EXECUTE_ENABLED``) is still off — this preserves the D9
    posture by default even after the deposit() implementation lands.
    """
    return CitrixClient(
        cfg.storefront_url,
        cfg.storefront_user,
        cfg.storefront_pass,
        headless=cfg.citrix_headless,
        insecure=cfg.storefront_insecure,
        screenshots_dir=screenshots_dir,
        read_only=read_only,
        store_path=cfg.storefront_store_path,
    )


def _proposal_payload(
    email:     dict,
    extracted: ExtractedDeposit,
    wallet:    WalletRecord,
    screenshots: list[str],
    *,
    operator_nickname: str,
) -> dict:
    """Shape matching the server's WininProposalInput TypeScript type.

    D-005: the extracted block carries a ``defaultReason`` rendered in the
    canonical IWCS format (``<source> M/D/YYYY h<MM><am|pm> <nickname>``).
    The CAO ledger UI prefills the editable Note input from this string,
    so Carlos sees what the bot will type into IWCS unless he overrides
    it before clicking Approve. The bot itself does NOT consume
    defaultReason — D3 (human-in-the-loop) requires that the typed-into-
    IWCS string is whatever Carlos approved (``approvedNote``), never a
    bot-synthesized value. defaultReason is the prefill, not the post.
    """
    received_at = email.get("receivedAt") or email.get("received_at")
    if not received_at:
        raise ValueError(
            f"email {email.get('id')!r} has no receivedAt — refusing to submit a proposal "
            f"without the originating email's timestamp"
        )

    # ISO-8601 → datetime for the canonical Reason. Python 3.11+ accepts
    # the trailing 'Z' shorthand; older versions don't, hence the swap.
    received_str = received_at if isinstance(received_at, str) else received_at.isoformat()
    received_dt = datetime.fromisoformat(received_str.replace("Z", "+00:00"))
    default_reason = format_canonical_reason(
        source   = extracted.source,
        when     = received_dt,
        nickname = operator_nickname,
    )

    extracted_payload = extracted.to_cao_payload()
    extracted_payload["defaultReason"] = default_reason

    return {
        "emailId":      extracted.email_id,
        "emailFrom":    email.get("from") or email.get("emailFrom") or "",
        "emailSubject": email.get("subject") or email.get("emailSubject") or "",
        "receivedAt":   received_at,
        "extracted":    extracted_payload,
        "wallet": {
            "phone":      wallet.phone,
            "customer":   wallet.customer,
            "balance":    wallet.balance,
            # lookedUpAt is filled in by the server if omitted.
        },
        "evidenceScreenshots": screenshots,
    }


# ─── ingest ──────────────────────────────────────────────────────────────────

@dataclass
class IngestStats:
    emails_seen:     int = 0
    proposals_sent:  int = 0
    parse_errors:    int = 0
    citrix_errors:   int = 0
    api_errors:      int = 0


def run_ingest_once(
    cfg: Config,
    *,
    screenshots_dir: Optional[Path] = None,
    email_source:    Optional[EmailSource] = None,
    cao_client:      Optional[CAOClient] = None,
    citrix_client:   Optional[CitrixClient] = None,
) -> IngestStats:
    """Single pass of the ingest pipeline. Returns stats."""
    stats = IngestStats()
    source = email_source or _email_source_from_config(cfg)
    emails = list(source.fetch_unprocessed())
    stats.emails_seen = len(emails)
    if not emails:
        log.info("ingest: no unprocessed emails — nothing to do")
        return stats

    cao = cao_client or CAOClient(cfg.cao_base_url, cfg.cao_worker_token)

    # Open Citrix once for all emails. Session cost amortizes across batch.
    own_citrix = citrix_client is None
    client = citrix_client or _new_citrix_client(cfg, screenshots_dir=screenshots_dir)
    if own_citrix:
        client.open()
    try:
        client.login()
        client.launch_iwcs()

        for email in emails:
            email_id = email.get("id", "<?>")
            log.info("ingest: processing %s", email_id)

            try:
                extracted = parse_email(email)
            except EmailParseError as err:
                stats.parse_errors += 1
                log.error("ingest: parse failed for %s: %s", email_id, err)
                # Do NOT mark_processed on parse failure — leave it for a human.
                continue

            try:
                shot = f"verify_{extracted.email_id}.png" if screenshots_dir else None
                wallet = client.verify_customer(extracted.phone, screenshot=shot)
            except Exception as err:
                stats.citrix_errors += 1
                log.exception("ingest: Citrix verify failed for %s: %s", email_id, err)
                # Leave unprocessed — next pass will retry.
                continue

            payload = _proposal_payload(
                email, extracted, wallet,
                screenshots=[shot] if shot else [],
                operator_nickname=cfg.operator_nickname,
            )
            try:
                doc = cao.submit_proposal(payload)
                stats.proposals_sent += 1
                log.info(
                    "ingest: posted proposal %s (match=%s, wallet=%s, balance=%s)",
                    doc.get("_id"),
                    doc.get("match", {}).get("overall"),
                    wallet.customer,
                    wallet.balance,
                )
            except CAOApiError as err:
                stats.api_errors += 1
                if err.status == 409:
                    # Already processed (not pending). Move forward; mark email done.
                    log.warning("ingest: %s already in terminal state, marking processed", email_id)
                else:
                    log.error("ingest: submit_proposal failed for %s: %s", email_id, err)
                    continue

            try:
                source.mark_processed(email_id)
            except EmailSourceError as err:
                log.error("ingest: mark_processed failed for %s: %s", email_id, err)
                # Not fatal — resubmitting the same proposal is a no-op while pending.

    finally:
        if own_citrix:
            client.close()

    log.info(
        "ingest complete: seen=%d sent=%d parse_errors=%d citrix_errors=%d api_errors=%d",
        stats.emails_seen, stats.proposals_sent, stats.parse_errors, stats.citrix_errors, stats.api_errors,
    )
    return stats


# ─── execute ─────────────────────────────────────────────────────────────────

@dataclass
class ExecuteStats:
    approved_seen:     int = 0
    executed_success:  int = 0
    executed_failed:   int = 0
    citrix_errors:     int = 0
    api_errors:        int = 0


def _tx_id(proposal_id: str) -> str:
    """Deterministic-ish transaction id. Real IWCS will supply its own."""
    return f"tx-{int(time.time())}-{proposal_id[-6:]}"


def run_execute_once(
    cfg: Config,
    *,
    screenshots_dir: Optional[Path] = None,
    cao_client:      Optional[CAOClient] = None,
    citrix_client:   Optional[CitrixClient] = None,
) -> ExecuteStats:
    """Pick up every approved proposal and execute it. Exits when none remain."""
    stats = ExecuteStats()
    cao = cao_client or CAOClient(cfg.cao_base_url, cfg.cao_worker_token)

    approved = cao.list_approved(limit=100)
    stats.approved_seen = len(approved)
    if not approved:
        log.info("execute: no approved rows — nothing to do")
        return stats

    own_citrix = citrix_client is None
    # Execute-mode constructs the client read_only=False ONLY when the kill
    # switch (cfg.execute_enabled) is on. Default deployment leaves it off,
    # so deposit() raises WriteOperationDisabled — preserving D9 posture.
    client = citrix_client or _new_citrix_client(
        cfg, screenshots_dir=screenshots_dir,
        read_only=not cfg.execute_enabled,
    )
    if own_citrix:
        client.open()
    try:
        client.login()
        client.launch_iwcs()

        # ── G-4: operator-role startup guard ────────────────────────────
        # When configured, probe a known-good customer to confirm the
        # bot's IWCS operator account actually has Adjust Balance +
        # Manage Vouchers visibility. Refuse to enter execute mode if
        # not — every approved row gets recorded as failed with a clear
        # message rather than discovering the misconfig row-by-row.
        #
        # Cache the PASS result on the client instance so we don't burn
        # vision tokens on every poll (default 2s). Failures are NOT
        # cached — a transient Citrix glitch shouldn't permanently lock
        # the supervisor out of execute mode; retry on the next cycle.
        if cfg.execute_enabled and cfg.operator_role_check_phone:
            cache_attr = "_orchestrator_role_check_passed"
            if getattr(client, cache_attr, False):
                log.debug("execute: operator-role guard already passed on this client — skipping")
                role = None
            else:
                log.info("execute: running operator-role guard against test phone %s",
                         cfg.operator_role_check_phone)
                role = client.verify_operator_role(cfg.operator_role_check_phone)
                if role.ok:
                    setattr(client, cache_attr, True)
            if role is not None and not role.ok:
                err_msg = (
                    f"operator role insufficient — adjust_balance_visible="
                    f"{role.adjust_balance_visible}, manage_vouchers_visible="
                    f"{role.manage_vouchers_visible}. {role.error or role.notes}"
                )
                log.error("execute: %s — refusing all %d approved rows",
                          err_msg, len(approved))
                for prop in approved:
                    pid = prop["_id"]
                    try:
                        cao.record_execution(pid, {
                            "txId":               _tx_id(pid),
                            "balanceBefore":      None,
                            "balanceAfter":       None,
                            "voucherApplied":     None,
                            "evidenceScreenshot": None,
                            "error":              err_msg,
                        })
                        stats.executed_failed += 1
                    except CAOApiError as api_err:
                        stats.api_errors += 1
                        log.error("execute: also failed to record role-check failure for %s: %s",
                                  pid, api_err)
                return stats

        for prop in approved:
            pid        = prop["_id"]
            extracted  = prop.get("extracted") or {}
            phone      = extracted.get("phone")
            # Honor approvedAmount when the human overrode the email amount
            # (D4: the approver can change the value before clicking Approve).
            amount = prop.get("approvedAmount")
            if amount is None:
                amount = extracted.get("amount")
            if not phone or not isinstance(amount, (int, float)):
                stats.api_errors += 1
                log.error("execute: proposal %s missing phone/amount in extracted block", pid)
                continue

            # approvedNote is the free-text Reason string Carlos confirmed at
            # approval time (D-005). It MUST flow through to IWCS — it is the
            # only audit free-text the system records. Empty/None is allowed
            # (the agent skips the Reason step in that case).
            approved_note = prop.get("approvedNote")
            note_str = approved_note if isinstance(approved_note, str) and approved_note.strip() else None

            log.info(
                "execute: running %s (phone=%s, $%.2f, note=%s)",
                pid, phone, float(amount),
                "<set>" if note_str else "<empty>",
            )
            # G-8: External reference threads the originating Gmail message
            # ID into the IWCS Adjust Balance form's External reference
            # field — gives auditors a deterministic backlink from IWCS
            # journal entries to the source email.
            email_id = prop.get("emailId")
            external_ref_str = email_id if isinstance(email_id, str) and email_id.strip() else None

            shot = f"exec_{pid}.png" if screenshots_dir else None
            try:
                outcome = client.deposit(
                    phone, float(amount),
                    note=note_str,
                    external_ref=external_ref_str,
                    screenshot=shot,
                    max_amount=cfg.max_deposit_amount,
                )
            except Exception as err:
                stats.citrix_errors += 1
                log.exception("execute: Citrix deposit raised for %s: %s", pid, err)
                # Record as failed so the ledger reflects reality.
                try:
                    cao.record_execution(pid, {
                        "txId":               _tx_id(pid),
                        "balanceBefore":      None,
                        "balanceAfter":       None,
                        "voucherApplied":     None,
                        "evidenceScreenshot": None,
                        "error":              f"worker exception: {err}",
                    })
                    stats.executed_failed += 1
                except CAOApiError as api_err:
                    stats.api_errors += 1
                    log.error("execute: also failed to record failure for %s: %s", pid, api_err)
                continue

            # ── Strict-zero coherence gate ──────────────────────────────────
            # The IWCS-internal delta check inside deposit() compares the
            # balance change against the amount we asked for (which is
            # approvedAmount, possibly an operator override). The
            # coherence gate is stricter: it compares the balance change
            # against extracted.amount — the email's stated value, the
            # customer's intent. Strict-zero applies here per
            # `feedback_cao_strict_zero_accounting`. Any non-zero
            # divergence flips the row to 'failed' even when deposit()
            # claimed success — the deposit posted, but the audit trail
            # records that books did not close and reconciliation is
            # required.
            if (
                outcome.error is None
                and outcome.balance_before is not None
                and outcome.balance_after is not None
            ):
                email_amount = extracted.get("amount")
                if isinstance(email_amount, (int, float)):
                    moved = round(outcome.balance_after - outcome.balance_before, 2)
                    coherence = check_amount_coherence(
                        email_amount     = float(email_amount),
                        deposited_amount = moved,
                    )
                    if not coherence.ok:
                        log.warning(
                            "execute: %s coherence failed (delta=%+.2f) — %s",
                            pid, coherence.delta, coherence.reason,
                        )
                        # Re-build the outcome with the coherence reason
                        # as the error. DepositOutcome is frozen, so use
                        # dataclasses.replace.
                        from dataclasses import replace as _replace
                        outcome = _replace(outcome, error=coherence.reason)

            # ── FTDM voucher issuance (D-007 + D-008) ──────────────────────
            # Triggered when the email was flagged as a first deposit AND
            # carries a promo code that maps to a known IWCS voucher type.
            # Failure here does NOT roll back a successful deposit — they
            # are physically separate IWCS actions, and the operator's
            # manual workflow likewise treats them as two steps. Voucher
            # outcome is surfaced through the ledger so the operator can
            # spot any rows where the deposit landed but the voucher needs
            # manual issuance.
            voucher_applied: Optional[dict] = None
            voucher_error:   Optional[str]  = None
            voucher_evidence: Optional[str] = None

            if outcome.error is None:
                is_first   = bool(extracted.get("isFirstDeposit"))
                promo_code = extracted.get("promoCode")
                spec       = lookup_voucher(promo_code) if is_first else None

                if is_first and promo_code and spec is None:
                    # D-008 safety property: refuse-on-unknown. The deposit
                    # still posts; the voucher is left for manual issuance.
                    voucher_error = (
                        f"first-deposit row had promo code {promo_code!r} but "
                        f"it is not in WININ_PROMO_CATALOG — voucher skipped. "
                        f"Issue manually in IWCS Manage Vouchers."
                    )
                    log.warning("execute: %s — %s", pid, voucher_error)

                elif is_first and spec is not None:
                    voucher_amount = voucher_amount_for(float(amount), spec)
                    voucher_shot   = f"voucher_{pid}.png" if screenshots_dir else None
                    log.info(
                        "execute: %s issuing FTDM voucher type=%r amount=%.2f (cap=%.2f)",
                        pid, spec.iwcs_voucher_type, voucher_amount, spec.max_amount,
                    )
                    try:
                        v_outcome = client.issue_voucher(
                            phone, spec.iwcs_voucher_type, voucher_amount,
                            description=spec.description,
                            note=note_str,  # G-2: same audit signal as deposit Reason
                            screenshot=voucher_shot,
                        )
                    except Exception as v_err:
                        voucher_error = (
                            f"voucher issuance raised: {v_err!s} — deposit posted "
                            f"successfully; issue voucher manually in IWCS."
                        )
                        log.exception("execute: %s voucher raise: %s", pid, v_err)
                    else:
                        voucher_evidence = (
                            str(v_outcome.evidence_path) if v_outcome.evidence_path else None
                        )
                        if v_outcome.error:
                            voucher_error = (
                                f"voucher issuance failed: {v_outcome.error} — "
                                f"deposit posted successfully; issue voucher "
                                f"manually in IWCS."
                            )
                            log.warning("execute: %s — %s", pid, voucher_error)
                        else:
                            voucher_applied = {
                                "code":   spec.code,
                                "amount": v_outcome.amount,
                            }
                            log.info(
                                "execute: %s voucher OK code=%s amount=%.2f",
                                pid, spec.code, v_outcome.amount,
                            )

            # Combine deposit + voucher errors into a single error string for
            # the ledger. Deposit success with voucher failure is recorded as
            # `executed` (deposit posted) with the voucher problem in error.
            combined_error = outcome.error
            if voucher_error and not combined_error:
                # Deposit OK, voucher needs attention. Use a clear prefix
                # so the operator can distinguish at a glance.
                combined_error = f"[voucher] {voucher_error}"

            # If the deposit produced an evidence path use it; otherwise the
            # voucher screenshot still has audit value if we have one.
            evidence = (
                str(outcome.evidence_path) if outcome.evidence_path
                else voucher_evidence
            )

            result = {
                "txId":                _tx_id(pid),
                "balanceBefore":       outcome.balance_before,
                "balanceAfter":        outcome.balance_after,
                "voucherApplied":      voucher_applied,
                "evidenceScreenshot":  evidence,
                "error":               combined_error,
            }
            try:
                cao.record_execution(pid, result)
                if outcome.error:
                    stats.executed_failed += 1
                    log.warning("execute: %s recorded as failed (%s)", pid, outcome.error)
                else:
                    stats.executed_success += 1
                    log.info(
                        "execute: %s done (%.2f → %.2f)",
                        pid,
                        outcome.balance_before or 0.0,
                        outcome.balance_after or 0.0,
                    )
            except CAOApiError as err:
                stats.api_errors += 1
                log.error("execute: record_execution failed for %s: %s", pid, err)

    finally:
        if own_citrix:
            client.close()

    log.info(
        "execute complete: seen=%d success=%d failed=%d citrix_errors=%d api_errors=%d",
        stats.approved_seen, stats.executed_success, stats.executed_failed,
        stats.citrix_errors, stats.api_errors,
    )
    return stats


# ─── supervisor ──────────────────────────────────────────────────────────────

_stop_requested = False

def _install_signal_handlers() -> None:
    def _handler(signum, _frame):
        global _stop_requested
        _stop_requested = True
        log.info("signal %d received — will stop after current cycle", signum)
    signal.signal(signal.SIGINT,  _handler)
    signal.signal(signal.SIGTERM, _handler)


def run_supervisor(
    cfg: Config,
    *,
    screenshots_dir: Optional[Path] = None,
    max_cycles:      Optional[int] = None,
) -> None:
    """Run ingest + execute in a loop until SIGINT/SIGTERM.

    ``max_cycles`` is for tests; set to None to run forever.
    """
    _install_signal_handlers()
    cycle = 0
    while not _stop_requested:
        cycle += 1
        log.info("── supervisor cycle %d ──", cycle)
        try:
            run_ingest_once(cfg, screenshots_dir=screenshots_dir)
            run_execute_once(cfg, screenshots_dir=screenshots_dir)
        except Exception:
            log.exception("supervisor cycle %d crashed — continuing after a pause", cycle)
        if max_cycles is not None and cycle >= max_cycles:
            log.info("supervisor reached max_cycles=%d, exiting", max_cycles)
            return
        if _stop_requested:
            return
        time.sleep(cfg.poll_interval_seconds)
