# First reconciliation — the RPA moved real money

**2026-07-28, ~04:02 Puerto Rico.** The winin RPA posted a real deposit into IWCS
for the first time, verified it, and the reconciler closed the loop against the
originating ATH-Móvil email.

```
customer      Carlos Zayas   (phone 7873875436, IWCS account dari_235)
amount        $5.00
balance       0.00 -> 5.00 USD
journal ref   98032
gates         duplicate false · over_credited null · error null
reconciled    sportsbook_emails.reconciled = True
              reconciled_ref 7873875436:963459511
finance view  total 1 · done 1 · outstanding 0
```

Verified three independent ways, deliberately not one:

1. the graph's own `strict_zero_check` — `balance_after - balance_before == amount`
2. a separate read-only `/verify` read-back — balance `5.0`
3. the captured post-submit frame — `ⓘ Journal posted. ID=98032`

The armed window was a single HTTP request. `WININ_EXECUTE_ENABLED` was set true,
the post fired, and an EXIT trap set it back to false; the two RPA crons were
paused for the duration and restored afterwards.

## Four attempts failed first. That is the interesting part.

Every failure was fail-closed — no money moved on any of them — and each exposed a
defect that **could not have been found while the system was disarmed**, because
`/deposit` returns `execute disabled` long before any of these gates run.

### 1. `/deposit` had been structurally unable to post for ~7 hours

```
pre_post_sync (money gate): live per-customer ledger sync failed
(search: customer on screen is 'Carlos Zayas' but the email expected None
 -- refusing to operate on a mismatched customer)
```

It read the right customer and refused anyway. `DepositRequest` carried no
customer-name field, so `expected_name` was `None` on every call; `64d448e` had
made the no-expectation case fail closed; `pre_post_sync` is default-ON. From
2026-07-27 20:29 onward every armed post would have died there.

Fixed in `eabda55`: the mirror-refresh leg is a READ and now passes
`require_expectation=False`; `DepositRequest` accepts `expected_name` so callers
can supply one and get a real identity comparison. A supplied name that
mismatches still refuses.

### 2. `balance_before` unreadable

```
read_balance_before: OCR read 'balance' failed (no balance token found);
WININ_READ_BACKEND=ocr forbids vision fallback — failing closed
```

`parse_balance` scans the whole page for a "Balance" label and takes the first
money token to its right. The Adjust-Balance page has seven such labels plus an
account number and a URL. Elsewhere that same scan returned **10.0 — the account
number `juanchy10`** (`parse_money('juanchy10') == 10.0`).

`balance_before` is one half of the subtraction `strict_zero_check` uses to prove
a deposit landed. Fixed in `eb1b338`: read from the calibrated rectangle, which
verifies at 0.96 on real frames.

### 3. The pre-click amount check could not see a filled field

```
pre-click amount check: amount reads None, expected 5.00 after 3 attempts
```

The form *did* say 5.00. The amount renders as small text inside the input box,
and full-page OCR drops exactly that — the same reason the compliance banner and
the dropdown selections needed crop+upscale. The gate retyped and re-read three
times, saw nothing each time, and refused. Correct call on a wrong reading.

Fixed in `425326d`: new `amount_input_region [338,316,470,334]`, measured against
a real 1920x1080 frame. The rect is deliberately **tight** — padding it out to the
box border makes `read_region_cropped`'s ink threshold report the crop as blank,
which is what the wider candidates did.

### 4. Self-inflicted: clobbered the canonical coords file

Copied the narrower 26-key **deployed** `/etc/winin-worker/iwcs-coords.json` over
the canonical 34-key `docs/sportsbook/iwcs-coords.prod.json`, dropping the voucher
coords and breaking 13 contract tests. Restored from git, then added only the one
new key. Same class of mistake the "never re-run `emit_coords` over the deployed
path" warning exists for.

## What this says about readiness

Before this run the money path had been reported as ready. It was not, and the
gap was invisible by construction: **a gate that can never pass looks exactly like
a safe system until you arm it.** Three separate always-fail conditions sat in the
path, none reachable while disarmed.

The safety posture held throughout. Four refusals, zero money moved, every failure
loud and specific rather than silent.

## What is now available that was not

The post-submit page finally exists as a captured frame on the normalized
1920x1080 surface, in `CAO.winin_process_ledger` (deposit_subgraph run of
2026-07-28, node `read_confirmation`). The success banner sits ~31px below the
Adjust-account / Clear row, matching the estimate taken from the 1440x900
walkthrough frame. `confirmation_text_region` and `ledger_ref_region` could now be
measured, though the full-page token read already extracts the journal ref without
them.

## Still open

- **IWCS's rejection wording has never been observed** — 306 call frames, 173
  walkthrough states, 377 transcript segments, no example. `strict_zero_check`
  therefore names a refusal from arithmetic (`no_effect`, balance unchanged)
  rather than from banner text. A real refusal will be captured automatically.
- Whether a deposit should be credited when the ATH-Móvil sender name differs
  from the registered account holder. That is a business decision, not an
  engineering one; the identity gate refuses and holds today.
