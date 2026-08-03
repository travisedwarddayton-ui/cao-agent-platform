# Name-region widening: correctness and regression validation

Date: 2026-08-03
Branch: `fix/name-region-truncation-v1`
Change under test: `customer_name_region` / `voucher_customer_name_region`
`[211,643,292,655]` (81px) to `[211,643,420,655]` (209px)

Verdict: the change is **correct** and carries **zero regressions**, but it is
**effectivity-neutral on its own**. It does not by itself reach the >99%
identity guarantee. It is a strict prerequisite for the matcher change that does.

---

## Ground truth used

All primary. Nothing sourced from this branch's own commit notes or comments.

| Source | What it gave |
|---|---|
| `/tmp/winin-agent.log` | 90 phone-keyed pairs `phone -> customer='<READ>' (matched expected='<TRUE>')`, plus 114 distinct name reads |
| Mongo `cao_platform.winin_customers` | 104 distinct real customer names (the population the gate compares against) |
| LanceDB `CAO.iwcs_ledger` | 6,555 rows / 936 scrapes / 54 accounts, confirming the live customer set |
| `winin_worker.name_match` | the live matcher, imported, not reimplemented |
| `/etc/winin-worker/iwcs-coords.json` + backups | deployed geometry, before and after |

Note: `/var/lib/winin-worker/iwcs_ledger.sqlite3` (10 rows, frozen 2026-07-22)
is a dead pre-migration remnant. The live ledger is LanceDB. No data was lost.

---

## Step 1. The truncation is real

Of the 90 phone-keyed pairs, **53 (58.9%)** produced a read shorter than the
true name. Longest read ever observed: 14 characters. Longest true name: 28.

```
'ANGELO Vale'    <- 'AngeloJoel Valentin Santiago'
'Fernando Ro'    <- 'Fernando Rodríguez Rivera'
'Luis Vargas'    <- 'Luis Arturo Vargas Peña'
'Hector Luis F'  <- 'hector luis reyes roman'
'Rhanyers Ens'   <- 'Rhanyers Encarnacion'
```

## Step 2/3. A glyph-advance model, fitted to the observed cut points

Fitted (font, size, text origin) so the model reproduces where the 81px crop
actually cut each of the 53 truncated reads.

- Best fit: Liberation Sans metrics, 11px, text origin x0 = 225
- Mean absolute error **0.58 characters**; within +/-1 char on **49/53 (92.5%)**

Robustness: 41 distinct (font, size, origin) fits land within 10% of the best
MAE. The worst-case origin among them is x0 = 248, which leaves only 172px
available at x2 = 420. The widest real name measures 144px. The conclusion holds
across every plausible fit.

## Step 4. Population fit

| | renders in full |
|---|---|
| OLD x2 = 292 (81px) | **39 / 104 (37.5%)** |
| NEW x2 = 420 (209px) | **104 / 104 (100.0%)** |

Name width percentiles: p50 71px, p95 106px, p99 136px, max 143px.
Available at x2 = 420: 195px. Headroom over the widest real name: 36%.

## Step 5. Effectivity, and the finding that matters

Metric: over every ordered pair of distinct real customers (10,712 pairs),
customer J is on screen while the deposit expected customer I. Correct
behaviour is refusal.

| | wrong customer refused |
|---|---|
| OLD x2 = 292 | 10,578 / 10,712 = **98.749%** |
| NEW x2 = 420 | 10,578 / 10,712 = **98.749%** |

**The widening does not move the number.** `names_match` falls through to
`first_names_match`, which compares the FIRST name only. The surname the crop
fix recovers is never consulted on the paths that leak.

All 134 leaks, by branch:

| branch | leaks |
|---|---|
| first name identical | 84 |
| first name Levenshtein <= 1 | 34 |
| first name prefix | 8 |
| first name nickname | 8 |

Examples: `Anthony Rivera` accepted for a deposit expecting `Anthony Pagan`;
`Bryan Arce` for `Brian Ortiz`; `AngeloJoel Valentin Santiago` for `Angel Bonilla`.

## Step 6. Regression

| check | result |
|---|---|
| same-customer accepted, OLD | 104 / 104 |
| same-customer accepted, NEW | 104 / 104 |
| simulated pairs passing at 81px that fail at 209px | **0** |
| 90 real logged pairs accepted, before and after | 90 / 90 both |
| `classify_name_read` non-`ok` verdicts at 209px | **0** |
| adjacent element in the y 643..655 band | nearest is x = 437 (`post_zip`, only after advanced-fields expand); x2 = 420 clears it by 17px |

Full suite, diffed against a `git worktree` at HEAD:

```
HEAD baseline : 16 failed, 862 passed, 1 skipped
with the fix  : 16 failed, 865 passed, 1 skipped
```

Identical failure set (5 `test_access_subgraph`, 10 `test_http_server`,
1 `test_monitor_iwcs_window`), all pre-existing per
`REMEDIATION_VALIDATION_20260728.md`. The +3 are the new contract tests.

---

## What actually reaches >99%

Candidate v2: keep `names_match`, then refuse when both names carry a surname
and those surnames contradict (no shared token, no prefix relation, Levenshtein > 1).

| | result |
|---|---|
| wrong customer refused | **10,712 / 10,712 = 100.000%** |
| same customer accepted | 104 / 104 = 100.0% |

**v2 is only safe on full-width reads.** Applied to today's truncated reads it
would falsely refuse **18 of 90** legitimate deposits (20%), because a truncated
surname reads as a contradicting one:

```
IWCS 'Richard Menc'  vs ATH 'Richard Mendez'
IWCS 'Alexander Ne'  vs ATH 'Alexander Negron'
IWCS 'Enrique Vazqa' vs ATH 'Enrique Vazquez'
```

Order of operations, therefore:

1. Widen the crop (this branch) and restart the sidecar.
2. Collect full-width reads and measure IWCS-display-name against ATH-email-name
   surname agreement. That agreement has **never been measurable**, because the
   surname has never been captured.
3. Enable v2 once that false-refusal rate is measured, not assumed.

### Honest limitation

v2's 100.000% is computed with ATH names on both sides of the comparison. The
real comparison is IWCS display name against ATH email name, and those are
different strings (`Kin Lopez` against `Kin López Meléndez`). Until step 2 above
runs, >99% end-to-end is **projected, not proven**. What is proven: the crop is
correct, costs nothing, and unblocks the measurement.

## Deployment state

`_CALIBRATED_COORDS` binds at module import (`search_subgraph.py:143`). The
sidecar started at 21:52:03; `/etc/winin-worker/iwcs-coords.json` was written at
21:53:01. **The running process still holds the 81px rect.** It needs a restart.
