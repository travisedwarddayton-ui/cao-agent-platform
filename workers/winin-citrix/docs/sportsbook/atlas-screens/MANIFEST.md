# IWCS UI Atlas — screenshot manifest

Durable capture of the IGT PlaySports Integrated Wallet (IWCS) UI census, 1920×1080,
Citrix HDX published Chrome on Xvfb `:99`, app version **23.21.2.1**, logged in as
`c.devarona` (Customer Services). Calibrated **2026-07-05**. Coordinates and the full
field/button index live in [`../iwcs-ui-atlas.md`](../iwcs-ui-atlas.md) and machine-readable
[`../iwcs-coords.json`](../iwcs-coords.json).

**Database index (added 2026-07-05).** The census is ingested as one tagged row per
frame — screen_key, purpose, click coordinates, region rects, image path, and a
description embedding — into a **local-only** LanceDB table `winin_ui_atlas` at
`/mnt/projects/hivemind-lancedb-private/` (deliberately **excluded** from the Proton
sync; unredacted PII never leaves the box). Built by
[`../../../ops/ingest_winin_atlas.py`](../../../ops/ingest_winin_atlas.py); query by key
or natural-language intent via [`../../../ops/atlas_lookup.py`](../../../ops/atlas_lookup.py).
_(Earlier revisions of this manifest labelled it "hivemind-indexed" before the ingestion
existed — that claim was premature and has been corrected here.)_

**PII handling.** The **repo-persisted** copies in this folder have the customer summary
header band (name/email/DOB/secret Q&A/identifiers) **blacked out**, and the dense-PII
frames (search-results list, full customer profile) are **not** persisted here. The
**unredacted** native frames are held only in the local-only `winin_ui_atlas` store and
the ephemeral session scratch `/tmp/winin-ops/atlas/`. Forms were captured with **empty
inputs** (no customer data entered). This is a read-only atlas; no mutating action
(Adjust account / Save voucher) was ever performed.

## Frames
| file | screen | shows |
|---|---|---|
| `01-login.png` | login (`/iwcs/login.faces`) | Username / Password / Login; language dropdown |
| `03b-landing-clean.png` | customer_search landing (`/search.faces`) | primary search form + quick account box + nav bar |
| `04-search-expanded.png` | customer_search (expanded, top) | all collapsible groups open: partner/location, join/suspension/verification, transaction/currency |
| `05-search-expanded-lower.png` | customer_search (expanded, lower) | credit-card/bank, tax/passport, IP-address groups + bottom Search/Clear |
| `deposit-adjust-balance.png` | adjust_balance (`/wallet/adjustaccount.faces`) ★RPA deposit core★ | Transaction class/type, Bank account, Amount, Value date, External reference, Reason, Adjust account/Clear (header redacted) |
| `deposit-txnclass-options.png` | adjust_balance | Transaction **class** options: Payment / Financial adjustment |
| `deposit-txntype-payment.png` | adjust_balance | Transaction **type** under Payment: `MPCM: Cheque withdrawal` |
| `deposit-txntype-financial-adjustment.png` | adjust_balance | Transaction **type** under Financial adjustment: `MDCB: Failed clawback write-off`, **`MFCM: Top up of credit account - manual`** (DEPOSIT), `MFDM: Down of credit account - manual` |
| `manage-vouchers-list.png` | manage_vouchers (`/wallet/vouchers.faces`) ★voucher core★ | Date-range filter + Show active only + Search/Add new |
| `voucher-issue-form.png` | manage_vouchers → Add new | Voucher type, Original amount, Description, Expiry date, Reason, Save/Cancel |
| `voucher-type-options.png` | manage_vouchers → Add new | 8 voucher templates incl. Customer Service Voucher, First Time Deposit Match ($250/$350/2026), Gana Con tus Panas $50 |

## Deposit recipe (RPA core)
Wallet → Adjust balance → class=`Financial adjustment` → type=`MFCM: Top up of credit account - manual`
→ Amount → Value date=today → External reference → Reason → **Adjust account** (mutating confirm).

## Voucher recipe (RPA core)
Profile → Manage vouchers → Add new → Voucher type → Original amount → Expiry → Reason → **Save** (mutating).

_Raw unredacted frames (incl. results-list + profile) remain only in the ephemeral session
scratch `/tmp/winin-ops/atlas/` and are not persisted to shared storage._
