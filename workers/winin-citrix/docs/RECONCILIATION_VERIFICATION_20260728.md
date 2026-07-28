# Verifying the first two reconciliations — 2026-07-28

Not "did the flag say True", but: did the customer receive exactly what the email
requested, exactly once, and is the credit provably ours.

## Verdict: both correct

| | Carlos Zayas | Johnny Cancel |
|---|---|---|
| phone | 7873875436 | 9393089517 |
| IWCS journal | **98032** | **98033** |
| our ext_reference | `WININ-20260728-1678b3e1` | `WININ-20260728-fdf86b2e` |
| credit in IWCS | $5.00 | $2.00 |
| emails claiming that ref | 1 | 1 |
| credits that day in IWCS | 1 | 1 |

The credits carry OUR idempotency key in `ext_reference` and in the description,
and the journal numbers match what `/deposit` returned, so they are provably the
rows we wrote rather than an employee's manual post that we happened to match
against. Exactly one credit each — no double-post. `reconciled_ref` resolves to
exactly one mirror row, claimed by exactly one email (1:1 holds).

## The balance "mismatch" was real customer activity

A live read-back gave Johnny Cancel **0.50**, not 2.00. That is not a
reconciliation failure — he wagered. From the refreshed ledger:

```
top-up  WININ-20260728-fdf86b2e   +$2.00   balance 2.00
Stake   TR-366038                 -$1.50   balance 0.50
```

The chain closes exactly against the live balance. Carlos still reads 5.00.

Worth stating as a rule: **a post-hoc balance check is not a reconciliation
check** for an active bettor. The credit's existence and provenance is the claim;
the balance moves on afterwards for reasons that have nothing to do with us.

## Defect found: the mirror double-counts our own posts

`_mirror_our_post` (`http_server.py`) records our deposit into the mirror as soon
as it lands, so `check_no_duplicate` can see it before the next scrape. Correct
intent. But it keys the row on a SYNTHETIC transaction id:

```python
transaction_id = int(zlib.crc32(seed.encode()))     # seed = idempotency_key
```

Verified: `crc32("WININ-20260728-1678b3e1") == 963459511` and
`crc32("WININ-20260728-fdf86b2e") == 2784715432` — exactly the ids sitting in
`iwcs_ledger`. IWCS's real transaction ids are ~7 digits (`1301145`).

So when the real scrape arrives it writes a SECOND row for the same credit under
the real id, and `merge_insert` cannot dedupe across two different keys.

Observed for Johnny Cancel after a fresh scrape:

```
tid=2784715432  ref=98033    ext=WININ-20260728-fdf86b2e  credit $2.00   <- ours
tid=1301145     ref=top-up   ext=(none)                   credit $2.00   <- scraped
tid=1301149     ref=TR-366038                             debit  $1.50   <- the stake

07/28 credit rows: 2, totalling $4.00 — for a single $2.00 credit
```

Carlos currently has only the synthetic row and will acquire the same duplicate
the moment the ledger sync scrapes him. Six rows carry `is_ours=1`, so earlier
posts are affected too.

### Blast radius

- **Aggregates over-count.** The sportsbook overview sums `credit_cents`, so
  deposit totals and anything derived from them inflate.
- **The duplicate gate is unaffected in the dangerous direction.**
  `find_matching_deposit` sees two matches instead of one, which makes it MORE
  likely to refuse. It cannot cause a double-post.
- **Reconciliation is unaffected.** The money in IWCS is correct; only the mirror
  double-represents it.

### Fix (not yet applied)

Reconcile the synthetic row against the real one when the scrape arrives, matching
on `ext_reference`, and drop or supersede the synthetic. Not done here because
this is money-adjacent data and the lakehouse no-drop rule applies — it wants a
deliberate, tested migration rather than an ad-hoc delete.

## Method note

Every claim above was checked against a source that could contradict it: the
email store for the 1:1 claim, the ledger mirror for provenance, a LIVE IWCS
read-back for the balance, and a fresh scrape when the live balance disagreed with
the mirror. The disagreement is what surfaced the defect — had I accepted
`reconciled=True` at face value, the double-count would still be invisible.
